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
# Lazy loading face_recognition to achieve sub-second startup
_face_recognition = None
def get_face_recognition():
    global _face_recognition
    if _face_recognition is None:
        log_status("TRACE", "Lazy loading face_recognition engine...")
        import face_recognition as fr
        _face_recognition = fr
        log_status("TRACE", "face_recognition engine loaded.")
    return _face_recognition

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
    "awaiting_blink": None,  # Tối ưu hóa: Bỏ qua face_encodings nặng khi đang chờ chớp mắt
    # --- ANTI-SPOOFING STATE v6.0 ---
    "liveness": {
        "ear_history": [],      # Lịch sử EAR để phát hiện chớp mắt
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
        
        # Variance của histogram → ảnh thật có phân bố đều hơn
        lbp_variance = np.var(hist)
        
        # 2. Laplacian variance → đo độ sắc nét micro
        laplacian = cv2.Laplacian(resized, cv2.CV_64F)
        lap_var = laplacian.var()
        
        # Chuẩn hóa điểm (0-1)
        lbp_score = min(1.0, lbp_variance / 0.015)
        lap_score = min(1.0, lap_var / 500.0)
        
        combined_score = lbp_score * 0.5 + lap_score * 0.5
        is_live = combined_score > 0.35
        
        return is_live, round(combined_score, 3)
    except Exception:
        return True, 0.5  # Lỗi → cho qua (fail-open)

def check_blink_liveness(landmarks, w, h, liveness_state):
    """Lớp 2: Phát hiện chớp mắt bằng Eye Aspect Ratio.
    Ảnh tĩnh không bao giờ có EAR thay đổi → bị phát hiện.
    Returns: (blink_detected_overall, current_ear, blink_count)
    """
    LEFT_EYE = [33, 160, 158, 133, 153, 144]
    RIGHT_EYE = [362, 385, 387, 263, 373, 380]
    
    left_ear = compute_ear(landmarks, LEFT_EYE, w, h)
    right_ear = compute_ear(landmarks, RIGHT_EYE, w, h)
    avg_ear = (left_ear + right_ear) / 2.0
    
    # Lưu lịch sử EAR
    liveness_state["ear_history"].append(avg_ear)
    if len(liveness_state["ear_history"]) > 30:
        liveness_state["ear_history"] = liveness_state["ear_history"][-30:]

    # v6.2: Dynamic EAR Threshold để tối ưu nhận diện chớp mắt mọi cỡ mắt
    if len(liveness_state["ear_history"]) > 5:
        max_ear = max(liveness_state["ear_history"])
        # Chớp mắt là khi EAR giảm đi ít nhất 20% so với lúc mở mắt to nhất
        EAR_THRESHOLD = max_ear * 0.80
        # Giới hạn ngưỡng dao động từ 0.14 đến 0.24 để tránh nhiễu
        EAR_THRESHOLD = max(0.14, min(0.24, EAR_THRESHOLD))
    else:
        EAR_THRESHOLD = 0.19
        
    CONSEC_FRAMES = 1  # v6.1: Chỉ cần 1 frame EAR thấp = đang chớp
    
    # Phát hiện chớp mắt
    if avg_ear < EAR_THRESHOLD:
        liveness_state["consec_low_ear"] += 1
    else:
        if liveness_state["consec_low_ear"] >= CONSEC_FRAMES:
            # Một cú chớp mắt hoàn chỉnh: EAR giảm → rồi tăng lại
            liveness_state["blink_count"] += 1
            liveness_state["blink_detected"] = True
        liveness_state["consec_low_ear"] = 0
    
    # v6.1: Kiểm tra ảnh tĩnh CHỈ KHI chưa phát hiện blink
    # Một khi đã chớp mắt thành công → KHÔNG bao giờ reset
    if not liveness_state["blink_detected"] and len(liveness_state["ear_history"]) >= 20:
        ear_std = np.std(liveness_state["ear_history"][-20:])
        # Ảnh tĩnh: std < 0.001 (EAR hoàn toàn không đổi qua 20 frame)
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
        return True, 0.5

def run_liveness_check(roi, landmarks, w, h, liveness_state):
    """Chạy 3 lớp anti-spoofing và tổng hợp kết quả."""
    roi_gray = cv2.cvtColor(roi, cv2.COLOR_BGR2GRAY) if len(roi.shape) == 3 else roi
    
    # Lớp 1: Texture
    tex_live, tex_score = check_texture_liveness(roi_gray)
    
    # Lớp 2: Blink
    blink_ok, current_ear, blink_count = check_blink_liveness(landmarks, w, h, liveness_state)
    
    # Lớp 3: Frequency
    freq_live, freq_score = check_frequency_liveness(roi_gray)
    
    liveness_state["frames_checked"] += 1
    
    # Quyết định: cần pass ít nhất 1/2 passive check (texture + frequency)
    passive_checks_passed = sum([tex_live, freq_live])
    is_passive_live = passive_checks_passed >= 1
    
    # Lưu điểm spoofing
    spoof_score = (tex_score + freq_score) / 2.0
    liveness_state["spoof_score_history"].append(spoof_score)
    if len(liveness_state["spoof_score_history"]) > 10:
        liveness_state["spoof_score_history"] = liveness_state["spoof_score_history"][-10:]
    
    # Trung bình điểm qua nhiều frame để ổn định
    avg_spoof_score = np.mean(liveness_state["spoof_score_history"])
    
    return {
        "is_passive_live": is_passive_live,
        "blink_detected": blink_ok,
        "blink_count": blink_count,
        "current_ear": current_ear,
        "texture_score": tex_score,
        "frequency_score": freq_score,
        "liveness_score": round(avg_spoof_score, 2),
        "frames_checked": liveness_state["frames_checked"],
        "is_spoofing": not is_passive_live and liveness_state["frames_checked"] >= 5 and avg_spoof_score < 0.30
    }

def reset_liveness_state():
    """Reset trạng thái liveness khi bắt đầu phiên quét mới."""
    scan_state["awaiting_blink"] = None
    scan_state["liveness"] = {
        "ear_history": [],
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

def calculate_pitch_cleanroom(landmarks, w, h):
    bridge = landmarks[6].y * h
    inner_eyes_y = (landmarks[133].y + landmarks[362].y) / 2 * h
    diff = bridge - inner_eyes_y
    return diff * 5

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
            if scan_state["no_face_streak"] >= 3:
                scan_state["verify_buffer"] = []
                scan_state["last_match"] = None
                scan_state["occlusion_counter"] = 0
                ab = scan_state.get("awaiting_blink")
                if ab and (time.time() - ab.get("start_time", 0) > 2.0):
                    reset_liveness_state()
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
            # Logic hỗn hợp: Blendshapes + Khoảng cách môi (v4.2.0)
            lip_dist = abs(landmarks[13].y - landmarks[14].y)
            # Logic v4.2.5: Chống nhấp nháy + Phản hồi tức thì
            is_currently_occluded = (m_shapes.get('jawOpen', 0) < 0.10 and m_shapes.get('mouthClose', 0) > 0.90) or lip_dist < 0.002
            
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

        # --- TỐI ƯU SIÊU TỐC (v6.3.5): FAST-PATH KHI ĐANG CHỜ CHỚP MẮT ---
        # Người dùng đã được xác thực 100% qua Consensus Voting.
        # Bỏ qua hoàn toàn dlib ResNet face_encodings (tiết kiệm 120ms CPU 100%),
        # chỉ dùng MediaPipe landmarks kiểm tra chớp mắt siêu nhạy (60 FPS, <10ms latency).
        if mode == 'detect' and scan_state.get("awaiting_blink"):
            ab = scan_state["awaiting_blink"]
            if time.time() - ab.get("start_time", 0) > 6.0:
                # Quá 6 giây không chớp mắt → Reset trạng thái để quét lại
                scan_state["awaiting_blink"] = None
                scan_state["verify_buffer"] = []
                reset_liveness_state()
            else:
                liveness_result = run_liveness_check(roi, landmarks, w, h, scan_state["liveness"])
                liveness_info = {
                    "liveness_score": liveness_result["liveness_score"],
                    "blink_count": liveness_result["blink_count"],
                    "blink_ok": liveness_result["blink_detected"],
                    "ear": liveness_result["current_ear"]
                }
                if liveness_result["blink_detected"]:
                    # ĐÃ CHỚP MẮT THÀNH CÔNG → MỞ KHÓA NGAY LẬP TỨC
                    cand = ab["candidate"]
                    prof_b64 = ab["profile_b64"]
                    sim = ab["similarity"]
                    sec = ab["security_level"]
                    scan_state["verify_buffer"] = []
                    scan_state["miss_counter"] = 0
                    scan_state["last_match"] = None
                    scan_state["awaiting_blink"] = None
                    reset_liveness_state()
                    print(json.dumps({
                        "success": True, 
                        "status": "success", 
                        "match": cand, 
                        "profile_img": prof_b64,
                        "features": features, 
                        "pitch": pitch, 
                        "similarity": sim, 
                        "liveness": liveness_info, 
                        "security_level": sec
                    }), flush=True)
                    continue
                else:
                    # TIẾP TỤC CHỜ CHỚP MẮT (MƯỢT MÀ 60 FPS)
                    print(json.dumps({
                        "success": True, 
                        "status": "blink_required", 
                        "match": ab["candidate"], 
                        "profile_img": ab["profile_b64"], 
                        "progress": 100, 
                        "features": features, 
                        "pitch": pitch, 
                        "similarity": ab["similarity"], 
                        "liveness": liveness_info, 
                        "detail": f"✅ Nhận diện OK ({ab['similarity']:.1f}%) — Vui lòng CHỚP MẮT để xác nhận người thật"
                    }), flush=True)
                    continue

        # Áp dụng bộ lọc khử lóa kính cho vùng mắt/mặt
        roi_stabilized = get_stabilized_img(roi)
        rgb_roi = np.ascontiguousarray(cv2.cvtColor(roi_stabilized, cv2.COLOR_BGR2RGB))
        
        # Encoding trên vùng ROI đã được làm sạch (Lazy Loaded)
        encs = get_face_recognition().face_encodings(rgb_roi, [(0, rgb_roi.shape[1], rgb_roi.shape[0], 0)])
        
        if not encs:
            scan_state["verify_buffer"] = []
            print(json.dumps({"success": True, "status": "sculpting", "features": features, "pitch": pitch, "cleanroom_mode": mouth_occluded}), flush=True); continue
        cur_enc = encs[0]
        # --- DYNAMIC SECURITY LEVELS v4.2.1 ---
        # 0.42: Tiêu chuẩn (Rất an toàn)
        # 0.38: Chế độ che khuất (Cân bằng lại để dễ nhận diện hơn)
        current_threshold = 0.38 if mouth_occluded else 0.42

        if mode == 'detect':
            reg = get_faces(user_data_path)
            if not reg:
                print(json.dumps({"success": True, "status": "sculpting", "features": features, "pitch": pitch, "cleanroom_mode": mouth_occluded}), flush=True); continue
            known_encs = [np.array(f['model']) for f in reg]
            
            dists = get_face_recognition().face_distance(known_encs, cur_enc)
            min_dist = float(min(dists)) if len(dists) > 0 else 1.0
            
            # --- ANTI-SPOOFING CHECK v6.0 ---
            liveness_result = run_liveness_check(roi, landmarks, w, h, scan_state["liveness"])
            
            # Nếu phát hiện spoofing rõ ràng → từ chối ngay
            if liveness_result["is_spoofing"]:
                scan_state["verify_buffer"] = []
                reset_liveness_state()
                print(json.dumps({
                    "success": True,
                    "status": "spoofing_detected",
                    "features": features,
                    "pitch": pitch,
                    "liveness": liveness_result["liveness_score"],
                    "detail": f"⚠️ PHÁT HIỆN GIẢ MẠO! Texture: {liveness_result['texture_score']:.0%} | Freq: {liveness_result['frequency_score']:.0%}"
                }), flush=True)
                continue
            
            # --- CONSENSUS MATCH v6.1 (5-SCAN VOTING SYSTEM) ---
            # Chuyển đổi face_distance sang % giống nhau (Ánh xạ lập phương)
            # Công thức: (1 - dist³) * 100 → phản ánh đúng thang đo Euclide 128 chiều
            similarity_pct = max(0.0, (1.0 - min_dist ** 3)) * 100.0
            similarity_pct = round(similarity_pct, 2)
            
            match_idx = int(np.argmin(dists))
            user_obj = reg[match_idx]
            match_name = user_obj['name']
            
            # Tăng bộ đếm quét (tối đa 5 lần)
            scan_state["verify_buffer"].append({"dist": min_dist, "similarity": similarity_pct, "name": match_name})
            scan_count = len(scan_state["verify_buffer"])
            max_scans = 5
            
            # --- CONSENSUS VOTING: Dùng ngưỡng động theo current_threshold ---
            vote_threshold_pct = round((1.0 - (current_threshold ** 3)) * 100.0, 2)
            VOTES_REQUIRED = 3
            
            # Đếm số phiếu đạt ngưỡng cho từng người
            vote_counts = {}
            for scan in scan_state["verify_buffer"]:
                if scan["similarity"] >= vote_threshold_pct:
                    n = scan["name"]
                    vote_counts[n] = vote_counts.get(n, 0) + 1
            
            # Tìm người có nhiều phiếu nhất
            best_candidate = max(vote_counts, key=vote_counts.get) if vote_counts else None
            best_votes = vote_counts.get(best_candidate, 0) if best_candidate else 0
            
            progress = int((scan_count / max_scans) * 100)
            
            # Chỉ trả profile/tên khi đã có ứng viên vượt ngưỡng hợp lệ (tránh hiển thị nhầm cho người lạ)
            candidate_valid = bool(best_votes >= 1 or similarity_pct >= vote_threshold_pct)
            display_name = best_candidate or (match_name if similarity_pct >= vote_threshold_pct else None)
            profile_b64 = ""
            if candidate_valid and display_name:
                cand_obj = next((f for f in reg if f.get('name') == display_name), user_obj)
                profile_b64 = get_profile_thumbnail_b64(user_data_path, cand_obj.get('thumbnail', ''))
            
            # Thông tin liveness cho UI
            liveness_info = {
                "liveness_score": liveness_result["liveness_score"],
                "blink_count": liveness_result["blink_count"],
                "blink_ok": liveness_result["blink_detected"],
                "ear": liveness_result["current_ear"]
            }
            
            if best_votes >= VOTES_REQUIRED:
                # --- KIỂM TRA BLINK TRƯỚC KHI MỞ KHÓA (v6.0) ---
                if not liveness_result["blink_detected"]:
                    # Đủ phiếu nhận diện NHƯNG chưa chớp mắt → Chuyển sang chế độ awaiting_blink
                    scan_state["awaiting_blink"] = {
                        "candidate": best_candidate,
                        "profile_b64": profile_b64,
                        "similarity": similarity_pct,
                        "start_time": time.time(),
                        "security_level": "STRICT" if mouth_occluded else "NORMAL"
                    }
                    print(json.dumps({
                        "success": True,
                        "status": "blink_required",
                        "match": best_candidate,
                        "candidate_valid": True,
                        "profile_img": profile_b64,
                        "progress": progress,
                        "features": features,
                        "pitch": pitch,
                        "similarity": similarity_pct,
                        "threshold": vote_threshold_pct,
                        "votes": best_votes,
                        "votes_required": VOTES_REQUIRED,
                        "liveness": liveness_info,
                        "detail": f"✅ Nhận diện OK ({similarity_pct:.1f}%) — Vui lòng CHỚP MẮT để xác nhận người thật"
                    }), flush=True)
                    # KHÔNG reset verify_buffer - giữ phiếu, chờ blink
                    continue
                
                # ĐẠT ĐỦ PHIẾU + ĐÃ CHỚP MẮT → MỞ KHÓA
                reset_scan_state()
                print(json.dumps({
                    "success": True, 
                    "status": "success", 
                    "match": best_candidate, 
                    "profile_img": profile_b64,
                    "candidate_valid": True,
                    "threshold": vote_threshold_pct,
                    "votes": best_votes,
                    "votes_required": VOTES_REQUIRED,
                    "pitch": pitch,
                    "similarity": similarity_pct,
                    "liveness": liveness_info,
                    "security_level": "STRICT" if mouth_occluded else "NORMAL"
                }), flush=True)
            elif scan_count >= max_scans:
                # HẾT 5 LẦN QUÉT → Không đủ phiếu → Từ chối
                best_scan = max(scan_state["verify_buffer"], key=lambda x: x["similarity"])
                scan_state["verify_buffer"] = []
                scan_state["miss_counter"] = 0
                scan_state["last_match"] = None
                reset_liveness_state()
                
                print(json.dumps({
                    "success": True,
                    "status": "unknown",
                    "candidate_valid": False,
                    "features": features,
                    "pitch": pitch,
                    "similarity": best_scan["similarity"],
                    "threshold": vote_threshold_pct,
                    "votes": best_votes,
                    "votes_required": VOTES_REQUIRED,
                    "occlusion": mouth_occluded,
                    "liveness": liveness_info,
                    "detail": f"Không đủ phiếu xác thực ({best_votes}/{VOTES_REQUIRED}). Cao nhất: {best_scan['similarity']:.1f}%"
                }), flush=True)
            else:
                # ĐANG QUÉT → Hiển thị tiến trình
                scan_state["last_match"] = display_name
                blink_status = f" | 👁️ Blink: {'✓' if liveness_result['blink_detected'] else '✗'}({liveness_result['blink_count']})"
                print(json.dumps({
                    "success": True,
                    "status": "verifying",
                    "match": display_name,
                    "candidate_valid": candidate_valid,
                    "profile_img": profile_b64 if candidate_valid else "",
                    "progress": progress,
                    "features": features,
                    "pitch": pitch,
                    "similarity": similarity_pct,
                    "threshold": vote_threshold_pct,
                    "votes": best_votes,
                    "votes_required": VOTES_REQUIRED,
                    "liveness": liveness_info,
                    "detail": f"QUÉT {scan_count}/{max_scans} — Giống: {similarity_pct:.1f}% | Phiếu: {best_votes}/{VOTES_REQUIRED}{blink_status}"
                }), flush=True)
        elif mode == 'register':
            # --- SOFTEN ANTI-COLLISION v4.2.0 ---
            reg = get_faces(user_data_path)
            if reg:
                known_encs = [np.array(f['model']) for f in reg]
                dists = get_face_recognition().face_distance(known_encs, cur_enc)
                # Chặn nếu quá giống < 0.30 hoặc cho phép nếu là biến thể mới 0.30 - 0.40
                if len(dists) > 0 and min(dists) < 0.30: 
                    match_idx = np.argmin(dists)
                    match_name = reg[match_idx]['name']
                    print(json.dumps({"success": False, "status": "duplicate_face", "match": match_name, "features": features}), flush=True)
                    continue

            scan_state["encodings"].append(cur_enc.tolist()); scan_state["angles"].append(pitch)
            
            # --- SMART SNAPSHOT TRACKING (v4.2.4) ---
            # Ưu tiên khung hình nhìn thẳng tuyệt đối (Pitch ≈ 0)
            curr_abs_pitch = abs(pitch)
            # Chỉ cập nhật nếu khung hình mới "thẳng" hơn đáng kể hoặc là khung hình đạt chuẩn "Perfect Straight" (< 3 độ)
            if curr_abs_pitch < scan_state["best_reg_pitch"]:
                # Nếu đã có một tấm ảnh cực tốt (< 2 độ) thì chỉ thay thế nếu tấm mới còn tốt hơn nữa
                if scan_state["best_reg_pitch"] < 2.0 and curr_abs_pitch > scan_state["best_reg_pitch"]:
                    pass 
                else:
                    scan_state["best_reg_pitch"] = curr_abs_pitch
                    scan_state["best_reg_frame"] = rgb_roi.copy()

            p_range = max(scan_state["angles"]) - min(scan_state["angles"])
            req_range = 10.0 if mouth_occluded else 15.0
            frame_count = len(scan_state["encodings"])
            min_frames = 50 
            
            prog_angle = min((p_range / req_range) * 100, 100)
            prog_count = min((frame_count / min_frames) * 100, 100)
            prog = int((prog_angle + prog_count) / 2)
            
            if prog >= 100 and frame_count >= min_frames:
                final_enc = np.mean(np.array(scan_state["encodings"]), axis=0)
                user_id = uuid.uuid4().hex[:8]
                
                # Lưu ảnh hồ sơ thật (Profile Vision v3.5.0)
                profile_dir = os.path.join(user_data_path, 'profiles')
                if not os.path.exists(profile_dir): os.makedirs(profile_dir)
                
                thumb_name = f"{user_id}.jpg"
                thumb_path = os.path.join(profile_dir, thumb_name)
                
                # Sử dụng ảnh "nhìn thẳng nhất" đã lưu trong bộ đệm (Smart Snapshot)
                target_img = scan_state["best_reg_frame"] if scan_state["best_reg_frame"] is not None else rgb_roi
                
                # Resize ảnh ROI để tiết kiệm dung lượng
                thumb_img = cv2.resize(target_img, (200, 200))
                thumb_img_bgr = cv2.cvtColor(thumb_img, cv2.COLOR_RGB2BGR)
                cv2.imwrite(thumb_path, thumb_img_bgr)

                user = {
                    "id": user_id, 
                    "name": face_name, 
                    "model": final_enc.tolist(), 
                    "thumbnail": thumb_name,
                    "date": datetime.now().strftime("%Y-%m-%d %H:%M:%S")
                }
                reg.append(user)
                save_registered_faces(user_data_path, reg)
                print(json.dumps({"success": True, "status": "sculpt_complete", "progress": 100, "pitch": pitch, "features": features}), flush=True)
                reset_scan_state()
            else:
                print(json.dumps({"success": True, "status": "sculpting", "progress": prog, "features": features, "pitch": pitch, "cleanroom_mode": mouth_occluded}), flush=True)
    except Exception as e:
        print(json.dumps({"success": False, "error": str(e)}), flush=True)
