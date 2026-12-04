import sys
import os

# Giới hạn số luồng BLAS/OMP để tránh bùng nổ ~650MB Private Commit trên CPU nhiều nhân
os.environ.setdefault("OPENBLAS_NUM_THREADS", "1")
os.environ.setdefault("OMP_NUM_THREADS", "1")
os.environ.setdefault("MKL_NUM_THREADS", "1")
os.environ.setdefault("NUMEXPR_NUM_THREADS", "1")

import json
import base64
# pyrefly: ignore [missing-import]
import cv2
# pyrefly: ignore [missing-import]
import numpy as np
# pyrefly: ignore [missing-import]
import mediapipe as mp
# pyrefly: ignore [missing-import]
from mediapipe.tasks import python
# pyrefly: ignore [missing-import]
from mediapipe.tasks.python import vision
# pyrefly: ignore [missing-import]
# Lazy loading InsightFace ArcFace ONNX (w600k_mbf.onnx, 512-D, ~15-25ms CPU)
_arcface_session = None
_arcface_input_name = None

def get_arcface_model_path():
    if getattr(sys, 'frozen', False):
        base_path = os.path.dirname(sys.executable)
        candidates = [
            os.path.join(base_path, '..', '..', 'models', 'w600k_mbf.onnx'),
            os.path.join(base_path, 'models', 'w600k_mbf.onnx'),
            os.path.join(os.path.dirname(base_path), 'models', 'w600k_mbf.onnx'),
            os.path.join(os.getcwd(), 'models', 'w600k_mbf.onnx'),
            os.path.join(os.getcwd(), 'resources', 'models', 'w600k_mbf.onnx')
        ]
        for c in candidates:
            if os.path.exists(c):
                return os.path.abspath(c)
        return os.path.join(base_path, 'models', 'w600k_mbf.onnx')
    return os.path.join(os.path.dirname(__file__), 'models', 'w600k_mbf.onnx')

def get_arcface_session():
    global _arcface_session, _arcface_input_name
    if _arcface_session is None:
        log_status("TRACE", "Lazy loading ArcFace ONNX engine...")
        import onnxruntime as ort
        opts = ort.SessionOptions()
        opts.intra_op_num_threads = 2
        opts.inter_op_num_threads = 1
        _arcface_session = ort.InferenceSession(
            get_arcface_model_path(),
            sess_options=opts,
            providers=['CPUExecutionProvider']
        )
        _arcface_input_name = _arcface_session.get_inputs()[0].name
        log_status("TRACE", "ArcFace ONNX engine loaded.")
    return _arcface_session, _arcface_input_name

import uuid
from datetime import datetime
import random
import time
import atexit

# --- AI CONFIG v3.1.0 (PRECISION OPTICS & HYBRID CYBER-SCAN) ---
def log_status(status, detail=""):
    print(json.dumps({"status": status, "detail": detail}), flush=True)

log_status("SCULPTOR_SHELL_INIT", "Precision Optics Core v6.0.0 Starting (Anti-Spoofing Enabled)...")

# State v2.8.0 + Anti-Spoofing v6.0
scan_state = {
    "is_active": False, 
    "encodings": [], 
    "angles": [],
    "verify_buffer": [], # Lưu trữ kết quả khớp liên tiếp (v2.8.0)
    "last_match": None,    # Lưu tên người dùng khớp gần nhất
    "best_reg_frame": None, # Ảnh nhìn thẳng nhất để làm profile
    "best_reg_pitch": 999.0, # Độ nghiêng thấp nhất tìm thấy
    "miss_counter": 0,       # Bộ đếm sai số linh hoạt (v4.2.0)
    "occlusion_counter": 0,
    "no_face_streak": 0,
    "reg_frame_tick": 0,
    "awaiting_blink": None,  # Legacy alias
    "ekyc": {
        "stage": "ALIGN",
        "align_streak": 0,
        "id_attempts": 0,
        "cooldown_until": 0.0,
        "candidate": None,
        "profile_b64": "",
        "similarity": 0.0,
        "security_level": "NORMAL",
        "threshold": 0.42,
        "challenge_type": None,
        "challenge_phase": 0,
        "challenge_start": 0.0,
        "baseline_yaw": 0.5,
        "base_fh": 0.4,
        "flash_seq": ["red", "blue"],
        "flash_phase_start": 0.0,
        "flash_samples": {"red": [], "blue": []},
        "prev_center": None
    },
    "reg_ekyc": {
        "step": 0,
        "hold_streak": 0,
        "base_yaw": 0.5,
        "base_pitch": 0.56,
        "templates": []
    },
    # --- ANTI-SPOOFING STATE v6.0 ---
    "liveness": {
        "ear_history": [],      # Lịch sử EAR để phát hiện chớp mắt
        "pitch_history": [],    # Lịch sử pitch để chặn ngước/cúi đầu lừa chớp mắt
        "was_open": False,      # Xác nhận mắt đã mở trước khi nhắm
        "pitch_unstable": False,# Cờ báo đầu đang ngước/cúi mạnh
        "blink_detected": False,# Đã phát hiện chớp mắt chưa
        "blink_count": 0,       # Số lần chớp mắt
        "consec_low_ear": 0,    # Số frame liên tiếp EAR thấp (đang nhắm)
        "spoof_score_history": [], # Lịch sử điểm spoofing
        "frames_checked": 0     # Số frame đã kiểm tra liveness
    }
}
last_biodata_update = 0
current_biodata = {"bpm": 72, "depth": 0.5, "focus": 0.95, "skin": "#00f2ff"}

# --- ANTI-SPOOFING ENGINE v6.0 (3-LAYER LIVENESS DETECTION) ---

def compute_ear(landmarks, eye_indices, w, h):
    """Tính Eye Aspect Ratio (EAR) từ 6 điểm landmark mắt.
    EAR = (|p2-p6| + |p3-p5|) / (2 * |p1-p4|)
    Mắt mở: ~0.25-0.35, Đang chớp: <0.21, Nhắm: <0.15
    """
    pts = [(landmarks[i].x * w, landmarks[i].y * h) for i in eye_indices]
    vertical_1 = np.sqrt((pts[1][0] - pts[5][0])**2 + (pts[1][1] - pts[5][1])**2)
    vertical_2 = np.sqrt((pts[2][0] - pts[4][0])**2 + (pts[2][1] - pts[4][1])**2)
    horizontal = np.sqrt((pts[0][0] - pts[3][0])**2 + (pts[0][1] - pts[3][1])**2)
    if horizontal < 1e-6:
        return 0.3  # Tránh chia cho 0
    return (vertical_1 + vertical_2) / (2.0 * horizontal)

def check_texture_liveness(roi_gray):
    """Lớp 1: Phân tích kết cấu bằng LBP + Laplacian.
    Ảnh thật có kết cấu vi mô (lỗ chân lông, nếp nhăn) → variance LBP cao.
    Ảnh chụp lại bị mất chi tiết → variance LBP thấp.
    Returns: (is_live, score) where score 0.0-1.0
    """
    try:
        resized = cv2.resize(roi_gray, (128, 128))
        
        # 1. LBP Vectorized (NumPy) — ~100x nhanh hơn Python loop
        center = resized[1:-1, 1:-1].astype(np.int16)
        lbp = np.zeros_like(center, dtype=np.uint8)
        lbp |= np.uint8(resized[0:-2, 0:-2] >= center) << 7  # top-left
        lbp |= np.uint8(resized[0:-2, 1:-1] >= center) << 6  # top
        lbp |= np.uint8(resized[0:-2, 2:]   >= center) << 5  # top-right
        lbp |= np.uint8(resized[1:-1, 2:]   >= center) << 4  # right
        lbp |= np.uint8(resized[2:,   2:]   >= center) << 3  # bottom-right
        lbp |= np.uint8(resized[2:,   1:-1] >= center) << 2  # bottom
        lbp |= np.uint8(resized[2:,   0:-2] >= center) << 1  # bottom-left
        lbp |= np.uint8(resized[1:-1, 0:-2] >= center)       # left
        
        # Tính histogram LBP và chuẩn hóa
        hist, _ = np.histogram(lbp.ravel(), bins=256, range=(0, 256))
        hist = hist.astype(np.float64)
        hist /= (hist.sum() + 1e-7)
        
        # Entropy Shannon của histogram LBP → da thật có phân bố vi cấu trúc phong phú (entropy cao)
        nonzero = hist[hist > 0]
        lbp_entropy = -np.sum(nonzero * np.log2(nonzero))
        
        # 2. Laplacian variance → đo độ sắc nét micro
        laplacian = cv2.Laplacian(resized, cv2.CV_64F)
        lap_var = laplacian.var()
        
        # Chuẩn hóa điểm (0-1)
        lbp_score = min(1.0, max(0.0, (lbp_entropy - 3.5) / 3.0))
        lap_score = min(1.0, lap_var / 400.0)
        
        combined_score = lbp_score * 0.55 + lap_score * 0.45
        is_live = combined_score > 0.38
        
        return is_live, round(combined_score, 3)
    except Exception:
        return False, 0.0  # Fail-closed khi lỗi phân tích texture

def check_blink_liveness(landmarks, w, h, liveness_state, blendshapes=None, pitch=0.0):
    """Lớp 2: Phát hiện chớp mắt kết hợp EAR 2D + MediaPipe Blendshapes + Pitch Stability Gate.
    Chặn triệt để ngước/cúi đầu lừa EAR 2D và ảnh tĩnh.
    Returns: (blink_detected_overall, current_ear, blink_count)
    """
    LEFT_EYE = [33, 160, 158, 133, 153, 144]
    RIGHT_EYE = [362, 385, 387, 263, 373, 380]
    
    left_ear = compute_ear(landmarks, LEFT_EYE, w, h)
    right_ear = compute_ear(landmarks, RIGHT_EYE, w, h)
    avg_ear = (left_ear + right_ear) / 2.0

    m_shapes = {s.category_name: s.score for s in blendshapes} if blendshapes else {}
    blink_l = m_shapes.get('eyeBlinkLeft', 0.0)
    blink_r = m_shapes.get('eyeBlinkRight', 0.0)
    avg_blink_bs = (blink_l + blink_r) / 2.0
    has_bs = bool(m_shapes)

    # Pitch Stability Gate: chặn ngước/cúi đầu làm co hình chiếu EAR 2D
    ph = liveness_state.setdefault("pitch_history", [])
    prev_pitch = ph[-1] if ph else pitch
    ph.append(pitch)
    if len(ph) > 10:
        del ph[:-10]
    recent_p = ph[-5:]
    pitch_delta = abs(pitch - prev_pitch)
    pitch_span = (max(recent_p) - min(recent_p)) if len(recent_p) >= 2 else 0.0
    pitch_unstable = (pitch_delta > 12.0) or (pitch_span > 22.0)
    liveness_state["pitch_unstable"] = pitch_unstable
    
    # Chỉ cập nhật baseline EAR khi đầu ổn định (tránh ngước lên làm hỏng ngưỡng)
    if not pitch_unstable:
        liveness_state["ear_history"].append(avg_ear)
        if len(liveness_state["ear_history"]) > 30:
            liveness_state["ear_history"] = liveness_state["ear_history"][-30:]

    if len(liveness_state["ear_history"]) > 3:
        max_ear = max(liveness_state["ear_history"])
        EAR_THRESHOLD = max(0.13, min(0.24, max_ear * 0.80))
    else:
        EAR_THRESHOLD = 0.19

    is_open = (not has_bs and avg_ear >= EAR_THRESHOLD) or (has_bs and avg_blink_bs < 0.25)
    if has_bs:
        bs_closed = (blink_l >= 0.36 and blink_r >= 0.36 and abs(blink_l - blink_r) < 0.35)
        is_closed = (not pitch_unstable) and bs_closed and (avg_ear < EAR_THRESHOLD or avg_blink_bs >= 0.50)
    else:
        is_closed = (not pitch_unstable) and (avg_ear < EAR_THRESHOLD)

    if pitch_unstable:
        liveness_state["consec_low_ear"] = 0
    elif is_closed and liveness_state.get("was_open", False):
        liveness_state["consec_low_ear"] += 1
    elif is_open:
        if liveness_state["consec_low_ear"] >= 1:
            liveness_state["blink_count"] += 1
            liveness_state["blink_detected"] = True
        liveness_state["consec_low_ear"] = 0
        liveness_state["was_open"] = True
    
    # Kiểm tra ảnh tĩnh CHỈ KHI chưa phát hiện blink
    if not liveness_state["blink_detected"] and len(liveness_state["ear_history"]) >= 20:
        ear_std = np.std(liveness_state["ear_history"][-20:])
        if ear_std < 0.001:
            liveness_state["blink_detected"] = False
            liveness_state["blink_count"] = 0
    
    return liveness_state["blink_detected"], round(avg_ear, 3), liveness_state["blink_count"]

# --- FFT LIVENESS PRECOMPUTED MASKS (Tối ưu hóa: Không cấp phát lại ma trận ở từng frame) ---
_FFT_SIZE = 128
_FFT_CROW, _FFT_CCOL = _FFT_SIZE // 2, _FFT_SIZE // 2
_R_LOW = int(_FFT_SIZE * 0.15)
_R_HIGH = int(_FFT_SIZE * 0.35)
_Y_GRID, _X_GRID = np.ogrid[:_FFT_SIZE, :_FFT_SIZE]
_LOW_FREQ_MASK = ((_Y_GRID - _FFT_CROW)**2 + (_X_GRID - _FFT_CCOL)**2) <= _R_LOW**2
_HIGH_FREQ_MASK = ((_Y_GRID - _FFT_CROW)**2 + (_X_GRID - _FFT_CCOL)**2) > _R_HIGH**2

def check_frequency_liveness(roi_gray):
    """Lớp 3: Phân tích phổ tần số Fourier để phát hiện moiré pattern.
    Màn hình LCD tạo ra peak tần số cao đặc trưng do pixel grid.
    Returns: (is_live, score) where score 0.0-1.0
    """
    try:
        resized = cv2.resize(roi_gray, (_FFT_SIZE, _FFT_SIZE)).astype(np.float64)
        
        # FFT 2D
        f_transform = np.fft.fft2(resized)
        f_shift = np.fft.fftshift(f_transform)
        magnitude = np.log1p(np.abs(f_shift))
        
        low_energy = np.sum(magnitude[_LOW_FREQ_MASK])
        high_energy = np.sum(magnitude[_HIGH_FREQ_MASK])
        total_energy = np.sum(magnitude) + 1e-7
        
        high_ratio = high_energy / total_energy
        
        score = max(0.0, 1.0 - (high_ratio / 0.40))
        is_live = high_ratio < 0.32
        
        return is_live, round(score, 3)
    except Exception:
        return False, 0.0

def run_liveness_check(roi, landmarks, w, h, liveness_state, blendshapes=None, pitch=0.0):
    """Chạy 3 lớp anti-spoofing và tổng hợp kết quả."""
    roi_gray = cv2.cvtColor(roi, cv2.COLOR_BGR2GRAY) if len(roi.shape) == 3 else roi
    
    # Lớp 1: Texture
    tex_live, tex_score = check_texture_liveness(roi_gray)
    
    # Lớp 2: Blink (EAR + Blendshapes + Pitch Gate)
    blink_ok, current_ear, blink_count = check_blink_liveness(
        landmarks, w, h, liveness_state, blendshapes=blendshapes, pitch=pitch
    )
    
    # Lớp 3: Frequency
    freq_live, freq_score = check_frequency_liveness(roi_gray)
    
    liveness_state["frames_checked"] += 1
    
    # Lưu điểm spoofing
    spoof_score = (tex_score + freq_score) / 2.0
    liveness_state["spoof_score_history"].append(spoof_score)
    if len(liveness_state["spoof_score_history"]) > 10:
        liveness_state["spoof_score_history"] = liveness_state["spoof_score_history"][-10:]
    
    # Trung bình điểm qua nhiều frame để ổn định
    avg_spoof_score = np.mean(liveness_state["spoof_score_history"])
    is_passive_live = tex_live or freq_live or (avg_spoof_score >= 0.25)
    
    return {
        "is_passive_live": is_passive_live,
        "blink_detected": blink_ok,
        "blink_count": blink_count,
        "current_ear": current_ear,
        "pitch_unstable": liveness_state.get("pitch_unstable", False),
        "texture_score": tex_score,
        "frequency_score": freq_score,
        "liveness_score": round(avg_spoof_score, 2),
        "frames_checked": liveness_state["frames_checked"],
        "is_spoofing": (liveness_state["frames_checked"] >= 15) and (not tex_live) and (not freq_live) and (avg_spoof_score < 0.18)
    }

def reset_liveness_state():
    """Reset trạng thái liveness khi bắt đầu phiên quét mới."""
    scan_state["awaiting_blink"] = None
    scan_state["liveness"] = {
        "ear_history": [],
        "pitch_history": [],
        "was_open": False,
        "pitch_unstable": False,
        "blink_detected": False,
        "blink_count": 0,
        "consec_low_ear": 0,
        "spoof_score_history": [],
        "frames_checked": 0
    }

def reset_scan_state():
    """Reset toàn bộ trạng thái phiên quét để tránh rò rỉ giữa các phiên."""
    scan_state["is_active"] = False
    scan_state["encodings"] = []
    scan_state["angles"] = []
    scan_state["verify_buffer"] = []
    scan_state["last_match"] = None
    scan_state["best_reg_frame"] = None
    scan_state["best_reg_pitch"] = 999.0
    scan_state["miss_counter"] = 0
    scan_state["occlusion_counter"] = 0
    scan_state["no_face_streak"] = 0
    scan_state["reg_frame_tick"] = 0
    scan_state["ekyc"] = {
        "stage": "ALIGN",
        "align_streak": 0,
        "id_attempts": 0,
        "cooldown_until": 0.0,
        "candidate": None,
        "profile_b64": "",
        "similarity": 0.0,
        "security_level": "NORMAL",
        "threshold": 0.42,
        "challenge_type": None,
        "challenge_phase": 0,
        "challenge_start": 0.0,
        "baseline_yaw": 0.5,
        "base_fh": 0.4,
        "flash_seq": ["red", "blue"],
        "flash_phase_start": 0.0,
        "flash_samples": {"red": [], "blue": []},
        "prev_center": None
    }
    scan_state["reg_ekyc"] = {
        "step": 0,
        "hold_streak": 0,
        "base_yaw": 0.5,
        "base_pitch": 0.56,
        "templates": []
    }
    reset_liveness_state()

def adjust_gamma(image, gamma=1.0):
    # Cân bằng lại độ sáng để khử lóa (v5.0)
    invGamma = 1.0 / gamma
    table = np.array([((i / 255.0) ** invGamma) * 255 for i in np.arange(0, 256)]).astype("uint8")
    return cv2.LUT(image, table)

def get_stabilized_img(img):
    # --- ADAPTIVE OPTICS v6.1 (FAST AUTO-GAMMA + CLAHE) ---
    # 1. Auto-Gamma: Phân tích độ sáng trung bình và tự động điều chỉnh
    gray_check = cv2.cvtColor(img, cv2.COLOR_BGR2GRAY)
    avg_brightness = np.mean(gray_check)
    
    if avg_brightness < 80:
        gamma = 1.8
    elif avg_brightness < 120:
        gamma = 1.3
    elif avg_brightness > 200:
        gamma = 0.7
    elif avg_brightness > 170:
        gamma = 0.85
    else:
        gamma = 1.0
    
    gamma_img = adjust_gamma(img, gamma=gamma)
    
    # 2. CLAHE: Tăng cường độ tương phản cục bộ để nhìn rõ con ngươi sau lớp kính
    lab = cv2.cvtColor(gamma_img, cv2.COLOR_BGR2LAB)
    l, a, b = cv2.split(lab)
    clahe = cv2.createCLAHE(clipLimit=3.0, tileGridSize=(8,8))
    cl = clahe.apply(l)
    limg = cv2.merge((cl,a,b))
    enhanced = cv2.cvtColor(limg, cv2.COLOR_LAB2BGR)
    
    # TỐI ƯU CỰC ĐẠI: Loại bỏ bilateralFilter(enhanced, 9, 75, 75) ngốn ~40ms CPU mỗi frame
    # CLAHE + Gamma đã mang lại độ tương phản hoàn hảo cho ResNet feature extraction.
    return enhanced

def align_face_roi(raw_img, landmarks, w, h, x1, y1, x2, y2):
    """Xoay phẳng vùng mặt theo trục 2 góc mắt ngoài (33, 263) để dlib trích xuất ổn định dù ngồi nghiêng/lệch."""
    p1 = (landmarks[33].x * w, landmarks[33].y * h)
    p2 = (landmarks[263].x * w, landmarks[263].y * h)
    if p1[0] > p2[0]:
        p1, p2 = p2, p1
    angle = float(np.degrees(np.arctan2(p2[1] - p1[1], p2[0] - p1[0])))
    if abs(angle) < 2.0 or abs(angle) > 35.0:
        return raw_img[y1:y2, x1:x2]
    cx, cy = (x1 + x2) * 0.5, (y1 + y2) * 0.5
    M = cv2.getRotationMatrix2D((cx, cy), angle, 1.0)
    rotated = cv2.warpAffine(raw_img, M, (w, h), flags=cv2.INTER_LINEAR, borderMode=cv2.BORDER_REPLICATE)
    aligned = rotated[y1:y2, x1:x2]
    return aligned if aligned.size > 0 else raw_img[y1:y2, x1:x2]

_ARCFACE_DST = np.array([
    [38.2946, 51.6963],
    [73.5318, 51.5014],
    [56.0252, 71.7366],
    [41.5493, 92.3655],
    [70.7299, 92.2041],
], dtype=np.float32)

def align_arcface_112(raw_img, landmarks, w, h):
    """Căn chỉnh 5 điểm chuẩn ArcFace (112x112) từ MediaPipe landmarks."""
    eye1 = ((landmarks[33].x + landmarks[133].x) * 0.5 * w, (landmarks[33].y + landmarks[133].y) * 0.5 * h)
    eye2 = ((landmarks[362].x + landmarks[263].x) * 0.5 * w, (landmarks[362].y + landmarks[263].y) * 0.5 * h)
    eye_l, eye_r = (eye1, eye2) if eye1[0] <= eye2[0] else (eye2, eye1)
    nose = (landmarks[1].x * w, landmarks[1].y * h)
    m1 = (landmarks[61].x * w, landmarks[61].y * h)
    m2 = (landmarks[291].x * w, landmarks[291].y * h)
    mouth_l, mouth_r = (m1, m2) if m1[0] <= m2[0] else (m2, m1)
    src = np.array([eye_l, eye_r, nose, mouth_l, mouth_r], dtype=np.float32)
    M, _ = cv2.estimateAffinePartial2D(src, _ARCFACE_DST, method=cv2.LMEDS)
    if M is None:
        return None
    return cv2.warpAffine(raw_img, M, (112, 112), flags=cv2.INTER_LINEAR, borderValue=0)

def extract_arcface_embedding(raw_img, landmarks, w, h):
    """Trích xuất vector 512-D chuẩn hóa L2 bằng ArcFace MobileFaceNet ONNX."""
    aligned = align_arcface_112(raw_img, landmarks, w, h)
    if aligned is None or aligned.size == 0:
        return None
    stabilized = get_stabilized_img(aligned)
    rgb = cv2.cvtColor(stabilized, cv2.COLOR_BGR2RGB).astype(np.float32)
    blob = ((rgb - 127.5) / 127.5).transpose(2, 0, 1)[np.newaxis, ...]
    sess, inp_name = get_arcface_session()
    emb = sess.run(None, {inp_name: blob})[0][0].astype(np.float32)
    norm = float(np.linalg.norm(emb))
    if norm < 1e-6:
        return None
    return emb / norm

def cosine_distances(known_encs, cur_enc):
    """Khoảng cách cosine (1 - cos_sim) giữa kho vector 512-D và vector hiện tại."""
    if not known_encs:
        return np.array([], dtype=np.float32)
    mat = np.asarray(known_encs, dtype=np.float32)
    norms = np.linalg.norm(mat, axis=1, keepdims=True) + 1e-8
    mat = mat / norms
    return 1.0 - np.dot(mat, cur_enc.astype(np.float32))

def calculate_pitch_cleanroom(landmarks, w, h):
    bridge = landmarks[6].y * h
    inner_eyes_y = (landmarks[133].y + landmarks[362].y) / 2 * h
    diff = bridge - inner_eyes_y
    return diff * 5

def compute_yaw_pos(landmarks):
    """Tỉ lệ vị trí ngang của chóp mũi giữa hai má (0.5 = nhìn thẳng).
    Ảnh đầu vào đã mirror từ renderer: quay trái → giảm (<0.39), quay phải → tăng (>0.61).
    """
    x_left = min(landmarks[234].x, landmarks[454].x)
    x_right = max(landmarks[234].x, landmarks[454].x)
    span = x_right - x_left
    if span < 1e-4:
        return 0.5
    return (landmarks[1].x - x_left) / span

def compute_pitch_pos(landmarks):
    """Tỉ lệ vị trí dọc của chóp mũi giữa trán (10) và cằm (152).
    Ngước lên → giảm (<= base - 0.055), Cúi xuống → tăng (>= base + 0.055).
    """
    y_top = landmarks[10].y
    y_bot = landmarks[152].y
    span = y_bot - y_top
    if span < 1e-4:
        return 0.56
    return (landmarks[1].y - y_top) / span

def sample_skin_rb(raw_img, landmarks, w, h):
    """Đo độ lệch kênh màu (R - B) riêng cho 3 vùng da (má trái, má phải, trán)."""
    pts = [123, 352, 151]
    vals = []
    for idx in pts:
        cx = int(landmarks[idx].x * w)
        cy = int(landmarks[idx].y * h)
        x1, x2 = max(0, cx - 6), min(w, cx + 7)
        y1, y2 = max(0, cy - 6), min(h, cy + 7)
        patch = raw_img[y1:y2, x1:x2]
        if patch.size > 0:
            b_mean = float(np.mean(patch[:, :, 0]))
            r_mean = float(np.mean(patch[:, :, 2]))
            vals.append(r_mean - b_mean)
        else:
            vals.append(0.0)
    return tuple(vals)

def select_diverse_templates(encodings, k=5):
    """Chọn tối đa k vector đại diện đa dạng nhất (medoid + farthest-point sampling)."""
    arr = np.array(encodings, dtype=np.float64)
    if len(arr) <= k:
        return [e.tolist() for e in arr]
    mean_vec = np.mean(arr, axis=0)
    dists_to_mean = np.linalg.norm(arr - mean_vec, axis=1)
    selected_idx = [int(np.argmin(dists_to_mean))]
    while len(selected_idx) < k:
        min_dists = np.min(
            [np.linalg.norm(arr - arr[i], axis=1) for i in selected_idx],
            axis=0
        )
        for i in selected_idx:
            min_dists[i] = -1.0
        selected_idx.append(int(np.argmax(min_dists)))
    return [arr[i].tolist() for i in selected_idx]

def build_known_bank(reg, expected_dim=512):
    """Trả về (known_encs, owner_objs) lọc đúng vector 512-D ArcFace."""
    encs = []
    owners = []
    for f in reg:
        templates = f.get('models')
        if templates and isinstance(templates, list) and len(templates) > 0:
            for t in templates:
                if len(t) == expected_dim:
                    encs.append(np.array(t, dtype=np.float32))
                    owners.append(f)
        elif 'model' in f and len(f['model']) == expected_dim:
            encs.append(np.array(f['model'], dtype=np.float32))
            owners.append(f)
    return encs, owners

def get_skin_color(img, landmarks, w, h):
    try:
        p1 = (int(landmarks[123].x * w), int(landmarks[123].y * h))
        c1 = img[p1[1], p1[0]]
        return '#{:02x}{:02x}{:02x}'.format(c1[2], c1[1], c1[0])
    except: return "#00f2ff"

def get_accessory_contours_v2(img, landmarks, w, h):
    try:
        # ROI khuôn mặt
        ys = [lm.y * h for lm in landmarks]; xs = [lm.x * w for lm in landmarks]
        y1, y2, x1, x2 = max(0, int(min(ys)) - 20), min(h, int(max(ys)) + 20), max(0, int(min(xs)) - 20), min(w, int(max(xs)) + 20)
        roi = img[y1:y2, x1:x2]
        if roi.size == 0: return []
        
        # --- PRECISION FILTERING v2.5.1 ---
        # 1. Bilateral Filter để làm mịn da nhưng giữ cạnh kính
        filtered = cv2.bilateralFilter(roi, 9, 75, 75)
        gray = cv2.cvtColor(filtered, cv2.COLOR_BGR2GRAY)
        
        # 2. Canny với ngưỡng động hoặc fix (giảm nhiễu)
        edges = cv2.Canny(gray, 100, 200)
        
        # 3. Nối các đường cạnh bị đứt khúc (Dilate)
        kernel = np.ones((2,2), np.uint8)
        edges = cv2.dilate(edges, kernel, iterations=1)
        edges = cv2.erode(edges, kernel, iterations=1)
        
        # Tìm contour
        contours, _ = cv2.findContours(edges, cv2.RETR_EXTERNAL, cv2.CHAIN_APPROX_SIMPLE)
        
        simplified = []
        for cnt in contours:
            # Chỉ lấy gọng kính hoặc vật thể đủ lớn và dài
            length = cv2.arcLength(cnt, False)
            if length > 60: # Tăng ngưỡng lọc nhiễu da (v2.5.1)
                # Làm mượt đường nét bằng xấp xỉ đa giác
                epsilon = 0.005 * length
                approx = cv2.approxPolyDP(cnt, epsilon, False)
                pts = [[(p[0][0] + x1) / w, (p[0][1] + y1) / h] for p in approx]
                simplified.append(pts)
        return simplified[:10]
    except: return []

# --- PATH RESOLUTION v2.7.0 (PACKAGING READY) ---
def get_model_path():
    # 1. Kiểm tra nếu đang chạy trong bản đóng gói EXE (PyInstaller)
    if getattr(sys, 'frozen', False):
        base_path = os.path.dirname(sys.executable)
        # Ưu tiên tìm trong resources/models (Cấu hình chuẩn v2.8.7)
        # EXE: resources/python_core/face_logic/face_logic.exe
        candidates = [
            os.path.join(base_path, '..', '..', 'models', 'face_landmarker.task'),
            os.path.join(base_path, 'models', 'face_landmarker.task'),
            os.path.join(os.path.dirname(base_path), 'models', 'face_landmarker.task'),
            os.path.join(os.getcwd(), 'models', 'face_landmarker.task'),
            os.path.join(os.getcwd(), 'resources', 'models', 'face_landmarker.task')
        ]
        for c in candidates:
            if os.path.exists(c): return os.path.abspath(c)
        
        return os.path.join(base_path, 'models', 'face_landmarker.task')
    
    # 2. Chế độ Development (chạy trực tiếp script)
    return os.path.join(os.path.dirname(__file__), 'models', 'face_landmarker.task')

# Setup Detector (v2.9.0 Traceable)
try:
    log_status("TRACE", "Searching for model path...")
    model_path = get_model_path()
    log_status("TRACE", f"Model path identified: {model_path}")
    
    if not os.path.exists(model_path):
        log_status("ERROR", f"Model file NOT FOUND at: {model_path}")
        sys.exit(1)

    log_status("TRACE", "Initializing MediaPipe Options (CPU Mode)...")
    # Sử dụng CPU để đảm bảo tương thích mọi phần cứng trong bản đóng gói (v2.9.0)
    base_options = python.BaseOptions(
        model_asset_path=model_path, 
        delegate=python.BaseOptions.Delegate.CPU
    )
    options = vision.FaceLandmarkerOptions(
        base_options=base_options, 
        output_face_blendshapes=True, 
        running_mode=vision.RunningMode.IMAGE, 
        num_faces=1
    )
    
    detector = vision.FaceLandmarker.create_from_options(options)
    atexit.register(lambda: detector.close()) # ĐẢM BẢO GIẢI PHÓNG TÀI NGUYÊN KHI THOÁT (v3.1.0)
    log_status("TRACE", "Detector Created Successfully.")
    
    log_status("READY", "Precision Engine Ready (v5.2).")
except Exception as e:
    log_status("ERROR", f"Initialization Failed: {str(e)}")
    sys.exit(1)

# Cache dữ liệu khuôn mặt (v3.0.0 - SMART SYNC)
registered_faces_cache = None
last_cache_mtime = 0
_thumbnail_cache = {}

def get_profile_thumbnail_b64(user_data_path, thumb_name):
    """Đọc và cache ảnh thumbnail theo mtime để không đọc đĩa ở mỗi frame."""
    if not user_data_path or not thumb_name:
        return ""
    profile_path = os.path.join(user_data_path, 'profiles', thumb_name)
    if not os.path.exists(profile_path):
        return ""
    try:
        mtime = os.path.getmtime(profile_path)
        cached = _thumbnail_cache.get(profile_path)
        if cached and cached[0] == mtime:
            return cached[1]
        with open(profile_path, "rb") as img_f:
            b64 = base64.b64encode(img_f.read()).decode('utf-8')
        _thumbnail_cache[profile_path] = (mtime, b64)
        return b64
    except Exception:
        return ""

def get_faces(user_data_path):
    global registered_faces_cache, last_cache_mtime
    json_path = os.path.join(user_data_path, 'faces_v2.json')
    
    if not os.path.exists(json_path):
        registered_faces_cache = []
        return []
        
    try:
        current_mtime = os.path.getmtime(json_path)
        # Nếu mtime đã thay đổi (hoặc chưa bao giờ đọc), thì phải đọc lại từ đĩa
        if registered_faces_cache is None or current_mtime > last_cache_mtime:
            with open(json_path, 'r', encoding='utf-8') as f:
                registered_faces_cache = json.load(f)
                last_cache_mtime = current_mtime
        return registered_faces_cache
    except Exception:
        return []

def save_registered_faces(user_data_path, faces):
    global registered_faces_cache
    registered_faces_cache = faces # Cập nhật cache ngay lập tức
    json_path = os.path.join(user_data_path, 'faces_v2.json')
    with open(json_path, 'w', encoding='utf-8') as f: 
        json.dump(faces, f, indent=4, ensure_ascii=False)

while True:
    line = sys.stdin.readline()
    if not line: break
    try:
        input_data = json.loads(line)
        mode, image_b64, face_name, user_data_path = input_data.get('mode'), input_data.get('image_data'), input_data.get('faceName', 'User'), input_data.get('user_data_path', '')
        if mode == 'reset_scan':
            reset_scan_state()
            print(json.dumps({"success": True, "status": "reset_ok"}), flush=True)
            continue
        if mode == 'shutdown':
            try:
                detector.close()
            except Exception:
                pass
            print(json.dumps({"success": True, "status": "shutdown_ok"}), flush=True)
            break
        if mode in ('lock_keys', 'unlock_keys'):
            continue
        if not image_b64: continue
        if mode == 'register' and not scan_state.get("is_active"):
            reset_scan_state()
            scan_state["is_active"] = True
        if mode == 'detect' and scan_state["liveness"]["frames_checked"] == 0:
            reset_liveness_state()  # Reset liveness khi bắt đầu phiên detect mới
        if isinstance(image_b64, str) and ',' in image_b64: image_b64 = image_b64.split(',')[1]
        img_bytes = base64.b64decode(image_b64)
        nparr = np.frombuffer(img_bytes, np.uint8)
        raw_img = cv2.imdecode(nparr, cv2.IMREAD_COLOR)
        if raw_img is None: continue
        h, w, _ = raw_img.shape
        rgb_img = cv2.cvtColor(raw_img, cv2.COLOR_BGR2RGB)
        mp_img = mp.Image(image_format=mp.ImageFormat.SRGB, data=rgb_img)
        res = detector.detect(mp_img)
        if not res.face_landmarks:
            scan_state["no_face_streak"] = scan_state.get("no_face_streak", 0) + 1
            if scan_state["no_face_streak"] >= 15:
                reset_scan_state()
            print(json.dumps({"success": False, "status": "no_face", "detail": "Không tìm thấy khuôn mặt"}), flush=True); continue
        scan_state["no_face_streak"] = 0
        landmarks = res.face_landmarks[0]
        blendshapes = res.face_blendshapes[0] if res.face_blendshapes else []
        pitch = calculate_pitch_cleanroom(landmarks, w, h)
        skin_hex = get_skin_color(raw_img, landmarks, w, h)
        # TỐI ƯU HÓA: Loại bỏ get_accessory_contours_v2(raw_img, landmarks, w, h) thừa thãi (tiết kiệm 30-40ms CPU)
        mouth_occluded = False
        if blendshapes:
            m_shapes = {s.category_name: s.score for s in blendshapes}
            is_currently_occluded = (
                m_shapes.get('jawOpen', 0) < 0.03
                and m_shapes.get('mouthClose', 0) > 0.92
                and m_shapes.get('mouthPucker', 0) < 0.05
                and m_shapes.get('mouthSmileLeft', 0) < 0.05
                and m_shapes.get('mouthSmileRight', 0) < 0.05
            )
            
            if is_currently_occluded:
                # Giới hạn counter tối đa là 10 để thoát trạng thái nhanh (0.3s)
                scan_state["occlusion_counter"] = min(10, scan_state.get("occlusion_counter", 0) + 1)
            else:
                scan_state["occlusion_counter"] = max(0, scan_state.get("occlusion_counter", 0) - 1)
            
            mouth_occluded = scan_state.get("occlusion_counter", 0) > 5
        sil_idx = [10, 338, 297, 332, 284, 251, 389, 356, 454, 323, 361, 288, 397, 365, 379, 378, 400, 377, 152, 148, 176, 149, 150, 136, 172, 58, 132, 93, 234, 127, 162, 21, 54, 103, 67, 109]
        le_idx = [33, 7, 163, 144, 145, 153, 154, 155, 133, 173, 157, 158, 159, 160, 161, 246]; re_idx = [263, 249, 390, 373, 374, 380, 381, 382, 362, 398, 384, 385, 386, 387, 388, 466]
        li_idx = [61, 146, 91, 181, 84, 17, 314, 405, 321, 375, 291, 308, 324, 318, 402, 317, 14, 87, 178, 88, 95, 185]
        li_iris = [468, 469, 470, 471, 472]; ri_iris = [473, 474, 475, 476, 477]
        mesh_h = [123, 50, 6, 280, 352]; mesh_v = [10, 151, 9, 8, 168, 6, 197, 195, 5, 4, 1, 19, 94, 2, 164, 0, 11]
        now = time.time()
        if now - last_biodata_update > 2:
            current_biodata.update({"bpm": random.randint(68, 85), "focus": round(random.uniform(0.92, 0.99), 2), "skin": skin_hex})
            last_biodata_update = now
        ys_px = [lm.y * h for lm in landmarks]; xs_px = [lm.x * w for lm in landmarks]
        y1, y2, x1, x2 = max(0, int(min(ys_px)) - 20), min(h, int(max(ys_px)) + 20), max(0, int(min(xs_px)) - 20), min(w, int(max(xs_px)) + 20)
        features = {
            "bbox": [round(x1 / w, 4), round(y1 / h, 4), round(x2 / w, 4), round(y2 / h, 4)],
            "silhouette": [[landmarks[i].x, landmarks[i].y] for i in sil_idx],
            "left_eye": [[landmarks[i].x, landmarks[i].y] for i in le_idx], "right_eye": [[landmarks[i].x, landmarks[i].y] for i in re_idx],
            "lips": [[landmarks[i].x, landmarks[i].y] for i in li_idx],
            "iris": {"left": [[landmarks[i].x, landmarks[i].y] for i in li_iris], "right": [[landmarks[i].x, landmarks[i].y] for i in ri_iris]},
            "mesh": {"horizontal": [[landmarks[i].x, landmarks[i].y] for i in mesh_h], "vertical": [[landmarks[i].x, landmarks[i].y] for i in mesh_v]},
            "bio": current_biodata,
            "occlusion": {"mouth": mouth_occluded}
        }
        
        # 3. CHỈNH SỬA VÙNG ROI (v2.8.0)
        roi = raw_img[y1:y2, x1:x2]
        if roi.size == 0: continue

        # --- BANK-GRADE eKYC STATE MACHINE (ALIGN -> VERIFY_ID -> LIVENESS -> CONFIRM) ---
        current_threshold = 0.46 if mouth_occluded else 0.52
        if mode == 'detect':
            ekyc = scan_state["ekyc"]
            yaw_pos = compute_yaw_pos(landmarks)
            nx1, ny1, nx2, ny2 = features["bbox"]
            cx, cy = (nx1 + nx2) * 0.5, (ny1 + ny2) * 0.5
            fh = ny2 - ny1

            # --- STAGE 3: LIVENESS (BANK-GRADE ZOOM-IN + ACTIVE SCREEN FLASH) ---
            if ekyc["stage"] == "LIVENESS":
                if time.time() - ekyc["challenge_start"] > 10.0:
                    ekyc["stage"] = "ALIGN"
                    ekyc["align_streak"] = 0
                    ekyc["id_attempts"] = 0
                    reset_liveness_state()
                    print(json.dumps({
                        "success": True,
                        "status": "verifying",
                        "progress": 10,
                        "ekyc_stage": "ALIGN",
                        "oval_aligned": False,
                        "flash_color": None,
                        "features": features,
                        "pitch": pitch,
                        "detail": "Hết thời gian xác thực — Nhìn thẳng để thử lại"
                    }), flush=True)
                    continue

                prev_c = ekyc.get("prev_center")
                if prev_c and float(np.hypot(cx - prev_c[0], cy - prev_c[1])) > 0.25:
                    reset_scan_state()
                    print(json.dumps({
                        "success": True,
                        "status": "spoofing_detected",
                        "flash_color": None,
                        "features": features,
                        "pitch": pitch,
                        "detail": "⚠️ PHÁT HIỆN CHUYỂN ĐỘNG BẤT THƯỜNG — THỬ LẠI!"
                    }), flush=True)
                    continue
                ekyc["prev_center"] = (cx, cy)

                liveness_result = run_liveness_check(
                    roi, landmarks, w, h, scan_state["liveness"],
                    blendshapes=blendshapes, pitch=pitch
                )
                liveness_info = {
                    "liveness_score": liveness_result["liveness_score"],
                    "blink_count": liveness_result["blink_count"],
                    "blink_ok": liveness_result["blink_detected"],
                    "ear": liveness_result["current_ear"]
                }

                if liveness_result["is_spoofing"]:
                    reset_scan_state()
                    print(json.dumps({
                        "success": True,
                        "status": "spoofing_detected",
                        "flash_color": None,
                        "features": features,
                        "pitch": pitch,
                        "liveness": liveness_result["liveness_score"],
                        "detail": "⚠️ PHÁT HIỆN GIẢ MẠO!"
                    }), flush=True)
                    continue

                phase = ekyc["challenge_phase"]
                if phase == 0:
                    if liveness_result["blink_detected"]:
                        ekyc["challenge_phase"] = 1
                        ekyc["flash_phase_start"] = time.time()
                        ekyc["flash_samples"] = {"red": [], "blue": []}
                        col = ekyc["flash_seq"][0]
                        print(json.dumps({
                            "success": True,
                            "status": "blink_required",
                            "match": ekyc["candidate"],
                            "profile_img": ekyc["profile_b64"],
                            "progress": 72,
                            "ekyc_stage": "LIVENESS",
                            "oval_aligned": True,
                            "flash_color": col,
                            "features": features,
                            "pitch": pitch,
                            "similarity": ekyc["similarity"],
                            "challenge_type": "bank_ekyc",
                            "challenge_label": "QUÉT ÁNH SÁNG",
                            "liveness": liveness_info,
                            "detail": "💡 GIỮ YÊN — ĐANG QUÉT PHẢN XẠ ÁNH SÁNG..."
                        }), flush=True)
                    else:
                        prompt_detail = "⚠️ GIỮ THẲNG ĐẦU — CHỚP MẮT TỰ NHIÊN" if liveness_result.get("pitch_unstable") else f"✅ {ekyc['candidate']} — 👁️ CHỚP MẮT TỰ NHIÊN"
                        print(json.dumps({
                            "success": True,
                            "status": "blink_required",
                            "match": ekyc["candidate"],
                            "profile_img": ekyc["profile_b64"],
                            "progress": 60,
                            "ekyc_stage": "LIVENESS",
                            "oval_aligned": True,
                            "flash_color": None,
                            "features": features,
                            "pitch": pitch,
                            "similarity": ekyc["similarity"],
                            "challenge_type": "bank_ekyc",
                            "challenge_label": "CHỚP MẮT",
                            "liveness": liveness_info,
                            "detail": prompt_detail
                        }), flush=True)
                    continue

                if phase == 1:
                    col = ekyc["flash_seq"][0]
                    elapsed = time.time() - ekyc["flash_phase_start"]
                    if elapsed >= 0.15:
                        ekyc["flash_samples"][col].append(sample_skin_rb(raw_img, landmarks, w, h))
                    if elapsed >= 0.50 and len(ekyc["flash_samples"][col]) >= 1:
                        ekyc["challenge_phase"] = 2
                        ekyc["flash_phase_start"] = time.time()
                        next_col = ekyc["flash_seq"][1]
                        print(json.dumps({
                            "success": True,
                            "status": "blink_required",
                            "match": ekyc["candidate"],
                            "profile_img": ekyc["profile_b64"],
                            "progress": 84,
                            "ekyc_stage": "LIVENESS",
                            "oval_aligned": True,
                            "flash_color": next_col,
                            "features": features,
                            "pitch": pitch,
                            "similarity": ekyc["similarity"],
                            "challenge_type": "bank_ekyc",
                            "challenge_label": "QUÉT ÁNH SÁNG",
                            "liveness": liveness_info,
                            "detail": "💡 GIỮ YÊN — ĐANG XÁC THỰC ÁNH SÁNG 3D..."
                        }), flush=True)
                    else:
                        print(json.dumps({
                            "success": True,
                            "status": "blink_required",
                            "match": ekyc["candidate"],
                            "profile_img": ekyc["profile_b64"],
                            "progress": 74,
                            "ekyc_stage": "LIVENESS",
                            "oval_aligned": True,
                            "flash_color": col,
                            "features": features,
                            "pitch": pitch,
                            "similarity": ekyc["similarity"],
                            "challenge_type": "bank_ekyc",
                            "challenge_label": "QUÉT ÁNH SÁNG",
                            "liveness": liveness_info,
                            "detail": "💡 GIỮ YÊN — ĐANG QUÉT PHẢN XẠ ÁNH SÁNG..."
                        }), flush=True)
                    continue

                # Phase 2: Flash Color 2 + 3-Zone Check + Final Identity Re-verify
                col = ekyc["flash_seq"][1]
                elapsed = time.time() - ekyc["flash_phase_start"]
                if elapsed >= 0.15:
                    ekyc["flash_samples"][col].append(sample_skin_rb(raw_img, landmarks, w, h))

                if elapsed >= 0.50 and len(ekyc["flash_samples"][col]) >= 1:
                    red_arr = np.mean(np.array(ekyc["flash_samples"]["red"]), axis=0)
                    blue_arr = np.mean(np.array(ekyc["flash_samples"]["blue"]), axis=0)
                    zone_deltas = red_arr - blue_arr
                    flash_delta = float(np.mean(zone_deltas))
                    zones_passed = int(np.sum(zone_deltas >= 1.5))
                    if flash_delta < 2.5 or zones_passed < 2:
                        reset_scan_state()
                        print(json.dumps({
                            "success": True,
                            "status": "spoofing_detected",
                            "flash_color": None,
                            "features": features,
                            "pitch": pitch,
                            "liveness": liveness_result["liveness_score"],
                            "detail": f"⚠️ KHÔNG PHÁT HIỆN PHẢN XẠ ÁNH SÁNG ({flash_delta:.1f}, {zones_passed}/3 vùng) — Tăng độ sáng màn hình hoặc không dùng ảnh/video!"
                        }), flush=True)
                        continue

                    re_enc = extract_arcface_embedding(raw_img, landmarks, w, h)
                    if re_enc is None:
                        print(json.dumps({
                            "success": True,
                            "status": "blink_required",
                            "match": ekyc["candidate"],
                            "profile_img": ekyc["profile_b64"],
                            "progress": 92,
                            "ekyc_stage": "LIVENESS",
                            "oval_aligned": True,
                            "flash_color": None,
                            "features": features,
                            "pitch": pitch,
                            "similarity": ekyc["similarity"],
                            "challenge_type": "zoom_flash",
                            "challenge_label": "ĐANG XÁC NHẬN",
                            "liveness": liveness_info,
                            "detail": "ĐANG XÁC NHẬN..."
                        }), flush=True)
                        continue

                    reg = get_faces(user_data_path)
                    cand_obj = next((f for f in reg if f.get('name') == ekyc["candidate"]), None)
                    cand_encs, _ = build_known_bank([cand_obj]) if cand_obj else ([], [])
                    re_dists = cosine_distances(cand_encs, re_enc) if cand_encs else np.array([], dtype=np.float32)
                    re_dist = float(np.min(re_dists)) if len(re_dists) > 0 else 1.0
                    re_limit = ekyc["threshold"] + 0.04

                    if re_dist > re_limit:
                        reset_scan_state()
                        print(json.dumps({
                            "success": True,
                            "status": "spoofing_detected",
                            "flash_color": None,
                            "features": features,
                            "pitch": pitch,
                            "liveness": liveness_result["liveness_score"],
                            "detail": "⚠️ PHÁT HIỆN ĐÁNH TRÁO KHUÔN MẶT!"
                        }), flush=True)
                        continue

                    cand = ekyc["candidate"]
                    prof_b64 = ekyc["profile_b64"]
                    sim = ekyc["similarity"]
                    sec = ekyc["security_level"]
                    liveness_info["flash_delta"] = round(flash_delta, 2)
                    reset_scan_state()
                    print(json.dumps({
                        "success": True,
                        "status": "success",
                        "match": cand,
                        "profile_img": prof_b64,
                        "progress": 100,
                        "oval_aligned": True,
                        "flash_color": None,
                        "features": features,
                        "pitch": pitch,
                        "similarity": sim,
                        "liveness": liveness_info,
                        "security_level": sec
                    }), flush=True)
                    continue

                print(json.dumps({
                    "success": True,
                    "status": "blink_required",
                    "match": ekyc["candidate"],
                    "profile_img": ekyc["profile_b64"],
                    "progress": 85,
                    "ekyc_stage": "LIVENESS",
                    "oval_aligned": True,
                    "flash_color": col,
                    "features": features,
                    "pitch": pitch,
                    "similarity": ekyc["similarity"],
                    "challenge_type": "zoom_flash",
                    "challenge_label": "QUÉT ÁNH SÁNG",
                    "liveness": liveness_info,
                    "detail": "💡 GIỮ YÊN — ĐANG XÁC THỰC ÁNH SÁNG 3D..."
                }), flush=True)
                continue

            # --- STAGE 1: ALIGN (0ms dlib, chỉ MediaPipe ~25 FPS) ---
            if ekyc["stage"] == "ALIGN":
                if time.time() < ekyc.get("cooldown_until", 0.0):
                    print(json.dumps({
                        "success": True,
                        "status": "unknown",
                        "candidate_valid": False,
                        "progress": 0,
                        "ekyc_stage": "ALIGN",
                        "oval_aligned": False,
                        "features": features,
                        "pitch": pitch,
                        "detail": "❌ KHUÔN MẶT KHÔNG KHỚP — Đang thử lại..."
                    }), flush=True)
                    continue

                prev_c = ekyc.get("prev_center")
                move_dist = float(np.hypot(cx - prev_c[0], cy - prev_c[1])) if prev_c else 0.0
                ekyc["prev_center"] = (cx, cy)

                guide = None
                if nx1 < 0.015 or nx2 > 0.985 or ny1 < 0.015 or ny2 > 0.985:
                    guide = "GIỮ TOÀN BỘ KHUÔN MẶT TRONG CAMERA"
                elif fh < 0.16:
                    guide = "NGỒI GẦN CAMERA HƠN MỘT CHÚT"
                elif fh > 0.92:
                    guide = "LÙI RA XA CAMERA MỘT CHÚT"
                elif abs(yaw_pos - 0.5) > 0.16:
                    guide = "HƯỚNG MẶT VỀ PHÍA CAMERA"
                elif move_dist > 0.035:
                    guide = "GIỮ YÊN KHUÔN MẶT..."

                if guide:
                    ekyc["align_streak"] = 0
                    print(json.dumps({
                        "success": True,
                        "status": "verifying",
                        "progress": 15,
                        "ekyc_stage": "ALIGN",
                        "oval_aligned": False,
                        "features": features,
                        "pitch": pitch,
                        "detail": guide
                    }), flush=True)
                    continue

                ekyc["align_streak"] += 1
                if ekyc["align_streak"] < 2:
                    print(json.dumps({
                        "success": True,
                        "status": "verifying",
                        "progress": 30,
                        "ekyc_stage": "ALIGN",
                        "oval_aligned": True,
                        "features": features,
                        "pitch": pitch,
                        "detail": "GIỮ YÊN KHUÔN MẶT..."
                    }), flush=True)
                    continue

                ekyc["stage"] = "VERIFY_ID"

            # --- STAGE 2: VERIFY_ID (Chạy ArcFace 512-D 1 lần duy nhất khi mặt đã thẳng) ---
            reg = get_faces(user_data_path)
            if not reg:
                print(json.dumps({"success": True, "status": "sculpting", "features": features, "pitch": pitch, "cleanroom_mode": mouth_occluded}), flush=True)
                continue

            known_encs, owners = build_known_bank(reg)
            if not known_encs:
                print(json.dumps({
                    "success": True,
                    "status": "unknown",
                    "candidate_valid": False,
                    "progress": 0,
                    "ekyc_stage": "ALIGN",
                    "oval_aligned": False,
                    "features": features,
                    "pitch": pitch,
                    "detail": "⚠️ Đã nâng cấp ArcFace AI 512-D — Vui lòng ĐĂNG KÝ LẠI khuôn mặt!"
                }), flush=True)
                continue

            cur_enc = extract_arcface_embedding(raw_img, landmarks, w, h)
            if cur_enc is None:
                ekyc["stage"] = "ALIGN"
                ekyc["align_streak"] = 0
                print(json.dumps({
                    "success": True,
                    "status": "verifying",
                    "progress": 20,
                    "ekyc_stage": "ALIGN",
                    "oval_aligned": False,
                    "features": features,
                    "pitch": pitch,
                    "detail": "GIỮ YÊN KHUÔN MẶT..."
                }), flush=True)
                continue

            dists = cosine_distances(known_encs, cur_enc)
            min_dist = float(np.min(dists)) if len(dists) > 0 else 1.0
            similarity_pct = round(max(0.0, min(100.0, (1.0 - min_dist) * 100.0)), 1)
            match_idx = int(np.argmin(dists)) if len(dists) > 0 else 0
            user_obj = owners[match_idx]
            ekyc["id_attempts"] += 1

            if min_dist <= current_threshold:
                flash_seq = random.choice([["red", "blue"], ["blue", "red"]])
                profile_b64 = get_profile_thumbnail_b64(user_data_path, user_obj.get('thumbnail', ''))
                reset_liveness_state()
                ekyc["stage"] = "LIVENESS"
                ekyc["candidate"] = user_obj['name']
                ekyc["profile_b64"] = profile_b64
                ekyc["similarity"] = similarity_pct
                ekyc["security_level"] = "STRICT" if mouth_occluded else "NORMAL"
                ekyc["threshold"] = current_threshold
                ekyc["challenge_type"] = "bank_ekyc"
                ekyc["challenge_phase"] = 0
                ekyc["challenge_start"] = time.time()
                ekyc["baseline_yaw"] = yaw_pos
                ekyc["base_fh"] = fh
                ekyc["flash_seq"] = flash_seq
                ekyc["flash_phase_start"] = time.time()
                ekyc["flash_samples"] = {"red": [], "blue": []}

                print(json.dumps({
                    "success": True,
                    "status": "blink_required",
                    "match": user_obj['name'],
                    "candidate_valid": True,
                    "profile_img": profile_b64,
                    "progress": 55,
                    "ekyc_stage": "LIVENESS",
                    "oval_aligned": True,
                    "flash_color": None,
                    "features": features,
                    "pitch": pitch,
                    "similarity": similarity_pct,
                    "challenge_type": "bank_ekyc",
                    "challenge_label": "CHỚP MẮT",
                    "detail": f"✅ {user_obj['name']} ({similarity_pct:.1f}%) — 👁️ CHỚP MẮT TỰ NHIÊN"
                }), flush=True)
                continue
            elif ekyc["id_attempts"] >= 2:
                ekyc["stage"] = "ALIGN"
                ekyc["align_streak"] = 0
                ekyc["id_attempts"] = 0
                ekyc["cooldown_until"] = time.time() + 1.2
                print(json.dumps({
                    "success": True,
                    "status": "unknown",
                    "candidate_valid": False,
                    "progress": 0,
                    "ekyc_stage": "ALIGN",
                    "oval_aligned": False,
                    "features": features,
                    "pitch": pitch,
                    "similarity": similarity_pct,
                    "detail": f"❌ Không khớp khuôn mặt ({similarity_pct:.1f}%)"
                }), flush=True)
                continue
            else:
                print(json.dumps({
                    "success": True,
                    "status": "verifying",
                    "progress": 40,
                    "ekyc_stage": "VERIFY_ID",
                    "oval_aligned": True,
                    "features": features,
                    "pitch": pitch,
                    "detail": "ĐANG XÁC MINH KHUÔN MẶT..."
                }), flush=True)
                continue

        elif mode == 'register':
            rekyc = scan_state["reg_ekyc"]
            yaw_pos = compute_yaw_pos(landmarks)
            pitch_pos = compute_pitch_pos(landmarks)
            steps_meta = [
                ("1/5 • NHÌN THẲNG", "1/5 • NHÌN THẲNG VÀO KHUNG OVAL"),
                ("2/5 • QUAY TRÁI", "2/5 • ⬅️ QUAY NHẸ ĐẦU SANG TRÁI"),
                ("3/5 • QUAY PHẢI", "3/5 • ➡️ QUAY NHẸ ĐẦU SANG PHẢI"),
                ("4/5 • NGƯỚC LÊN", "4/5 • ⬆️ NGƯỚC NHẸ ĐẦU LÊN"),
                ("5/5 • CÚI XUỐNG", "5/5 • ⬇️ CÚI NHẸ ĐẦU XUỐNG"),
            ]
            step = min(rekyc["step"], 4)
            step_label, step_prompt = steps_meta[step]

            angle_ok = False
            if step == 0:
                angle_ok = abs(yaw_pos - 0.5) <= 0.14
            elif step == 1:
                angle_ok = (yaw_pos - rekyc["base_yaw"]) <= -0.085
            elif step == 2:
                angle_ok = (yaw_pos - rekyc["base_yaw"]) >= 0.085
            elif step == 3:
                angle_ok = (pitch_pos - rekyc["base_pitch"]) <= -0.055
            elif step == 4:
                angle_ok = (pitch_pos - rekyc["base_pitch"]) >= 0.055

            if not angle_ok:
                rekyc["hold_streak"] = 0
                print(json.dumps({
                    "success": True,
                    "status": "sculpting",
                    "progress": step * 20,
                    "oval_aligned": False,
                    "reg_label": step_label,
                    "detail": step_prompt,
                    "features": features,
                    "pitch": pitch,
                    "cleanroom_mode": mouth_occluded
                }), flush=True)
                continue

            rekyc["hold_streak"] += 1
            if step == 0 and rekyc["hold_streak"] < 2:
                print(json.dumps({
                    "success": True,
                    "status": "sculpting",
                    "progress": 10,
                    "oval_aligned": True,
                    "reg_label": step_label,
                    "detail": "GIỮ YÊN KHUÔN MẶT...",
                    "features": features,
                    "pitch": pitch,
                    "cleanroom_mode": mouth_occluded
                }), flush=True)
                continue

            cur_enc = extract_arcface_embedding(raw_img, landmarks, w, h)
            if cur_enc is None:
                print(json.dumps({
                    "success": True,
                    "status": "sculpting",
                    "progress": step * 20,
                    "oval_aligned": True,
                    "reg_label": step_label,
                    "detail": step_prompt,
                    "features": features,
                    "pitch": pitch,
                    "cleanroom_mode": mouth_occluded
                }), flush=True)
                continue

            reg = get_faces(user_data_path)
            if step == 0:
                if reg:
                    known_encs, owners = build_known_bank(reg)
                    dists = cosine_distances(known_encs, cur_enc) if known_encs else np.array([], dtype=np.float32)
                    if len(dists) > 0 and float(np.min(dists)) < 0.52:
                        match_idx = int(np.argmin(dists))
                        match_name = owners[match_idx]['name']
                        print(json.dumps({"success": False, "status": "duplicate_face", "match": match_name, "features": features}), flush=True)
                        reset_scan_state()
                        continue
                rekyc["base_yaw"] = yaw_pos
                rekyc["base_pitch"] = pitch_pos
                scan_state["best_reg_frame"] = cv2.cvtColor(align_face_roi(raw_img, landmarks, w, h, x1, y1, x2, y2), cv2.COLOR_BGR2RGB)

            rekyc["templates"].append(cur_enc.tolist())
            rekyc["step"] += 1
            rekyc["hold_streak"] = 0

            if rekyc["step"] < 5:
                next_label, next_prompt = steps_meta[rekyc["step"]]
                print(json.dumps({
                    "success": True,
                    "status": "sculpting",
                    "progress": rekyc["step"] * 20,
                    "oval_aligned": True,
                    "reg_label": next_label,
                    "detail": next_prompt,
                    "features": features,
                    "pitch": pitch,
                    "cleanroom_mode": mouth_occluded
                }), flush=True)
            else:
                final_enc = np.mean(np.array(rekyc["templates"], dtype=np.float32), axis=0)
                final_norm = float(np.linalg.norm(final_enc))
                if final_norm > 1e-6:
                    final_enc = final_enc / final_norm
                if reg:
                    known_encs, owners = build_known_bank(reg)
                    final_dists = cosine_distances(known_encs, final_enc) if known_encs else np.array([], dtype=np.float32)
                    if len(final_dists) > 0 and float(np.min(final_dists)) < 0.52:
                        match_idx = int(np.argmin(final_dists))
                        match_name = owners[match_idx]['name']
                        print(json.dumps({"success": False, "status": "duplicate_face", "match": match_name, "features": features}), flush=True)
                        reset_scan_state()
                        continue
                user_id = uuid.uuid4().hex[:8]

                profile_dir = os.path.join(user_data_path, 'profiles')
                if not os.path.exists(profile_dir): os.makedirs(profile_dir)

                thumb_name = f"{user_id}.jpg"
                thumb_path = os.path.join(profile_dir, thumb_name)
                target_img = scan_state["best_reg_frame"] if scan_state["best_reg_frame"] is not None else cv2.cvtColor(roi, cv2.COLOR_BGR2RGB)
                thumb_img = cv2.resize(target_img, (200, 200))
                thumb_img_bgr = cv2.cvtColor(thumb_img, cv2.COLOR_RGB2BGR)
                cv2.imwrite(thumb_path, thumb_img_bgr)

                user = {
                    "id": user_id,
                    "name": face_name,
                    "model": final_enc.tolist(),
                    "models": rekyc["templates"],
                    "thumbnail": thumb_name,
                    "date": datetime.now().strftime("%Y-%m-%d %H:%M:%S")
                }
                reg.append(user)
                save_registered_faces(user_data_path, reg)
                print(json.dumps({
                    "success": True,
                    "status": "sculpt_complete",
                    "progress": 100,
                    "oval_aligned": True,
                    "pitch": pitch,
                    "features": features
                }), flush=True)
                reset_scan_state()
    except Exception as e:
        print(json.dumps({"success": False, "error": str(e)}), flush=True)
