const { ipcRenderer } = require('electron');
const path = require('path');
const fs = require('fs');

// --- APP STATE V2.3.4.6 (PERSONALIZED PRO MASTER) ---
let isProcessing = false;
let isRegistering = false;
let isLocked = true;
let currentRegisteringName = "";
let scanProgress = 0;

// Roulette System v4.1
let rouletteInterval = null;
let profilePool = [];
let pythonReady = false;
let pythonProcessing = false;
let USER_DATA_PATH = "";
let APP_CONFIG = { adminPass: '123456', secretPass: '999999' };
let currentAuthAction = "";
let cameraStream = null;
let currentFPS = 10; // Mặc định 10 FPS để tiết kiệm CPU khi chờ (v4.2.0)
let scanTimeout = null; // Quản lý thời gian chờ quét (v4.5.0)
let scanSessionId = 0; // Token chống race condition khi đóng/mở camera nhanh
let frameTimer = null;
let pythonWatchdog = null;
let clockInterval = null;

// UI ELEMENTS
const video = document.getElementById('video');
const overlayCanvas = document.getElementById('canvas');
const octx = overlayCanvas?.getContext('2d');
const scanScreen = document.getElementById('scan-screen');
const lockScreen = document.getElementById('lock-screen');
const scanStatusMsg = document.getElementById('scan-status-msg');
const progressBar = document.getElementById('scan-progress-bar');
const completionText = document.getElementById('completion-text');
const sculptorCanvas = document.getElementById('sculptor-canvas');
const sctx = sculptorCanvas?.getContext('2d');
const clockTime = document.getElementById('clock-time');
const clockDate = document.getElementById('clock-date');

function startClock() {
    updateClock();
    if (!clockInterval) {
        clockInterval = setInterval(updateClock, 1000);
    }
}

function stopClock() {
    if (clockInterval) {
        clearInterval(clockInterval);
        clockInterval = null;
    }
}

// --- INITIALIZATION ---
window.addEventListener('DOMContentLoaded', () => {
    startClock();
    loadSettings();
    ipcRenderer.send('get-ai-status');
    
    if (sculptorCanvas) {
        sculptorCanvas.width = 300;
        sculptorCanvas.height = 400;
    }

    // Tương tác phím Enter (v2.3.2+)
    document.addEventListener('keyup', (e) => {
        if (e.key === 'Enter') {
            const activeModal = document.querySelector('.modal.active');
            if (activeModal) {
                const primaryBtn = activeModal.querySelector('.primary-btn');
                if (primaryBtn) primaryBtn.click();
            }
        } else if (e.key === 'Escape') {
            if (isProcessing) {
                stopScan();
            } else if (document.getElementById('password-modal')?.classList.contains('active')) {
                closeModal('password-modal');
                if (currentAuthAction === 'exit' && !isLocked) {
                    ipcRenderer.send('cancel-exit-modal');
                }
            }
        }
    });

    // Trình lắng nghe sự kiện nút bấm (v2.3.2.1)
    document.getElementById('save-settings-btn')?.addEventListener('click', saveAdvancedSettings);
    document.getElementById('close-management-btn')?.addEventListener('click', () => closeModal('management-modal'));
    document.getElementById('close-modal-btn')?.addEventListener('click', () => {
        closeModal('password-modal');
        if (currentAuthAction === 'exit' && !isLocked) {
            ipcRenderer.send('cancel-exit-modal');
        }
    });
    document.getElementById('close-notification-btn')?.addEventListener('click', () => closeModal('notification-modal'));
    document.getElementById('cancel-scan-btn')?.addEventListener('click', stopScan);
    
    document.getElementById('confirm-yes-btn')?.addEventListener('click', () => {
        if (window.pendingDeleteId) {
            executeDeleteFace(window.pendingDeleteId);
            closeModal('confirmation-modal');
        }
    });
    document.getElementById('confirm-no-btn')?.addEventListener('click', () => closeModal('confirmation-modal'));
});

function updateClock() {
    const now = new Date();
    if (clockTime) clockTime.innerText = now.toLocaleTimeString('vi-VN', { hour12: false });
    if (clockDate) clockDate.innerText = now.toLocaleDateString('vi-VN', { weekday: 'long', day: '2-digit', month: '2-digit', year: 'numeric' });
}

function isVirtualCameraLabel(label = '') {
    return /virtual|phone link|obs|droidcam|iriun|camo|snap camera|manycam|epoccam|ivcam|xsplit|nvidia broadcast|vcam|办公套件|摄像头/i.test(label);
}

function scoreCameraDevice(device) {
    const label = device?.label || '';
    let score = 0;
    if (isVirtualCameraLabel(label)) score -= 100;
    if (/\([0-9a-f]{4}:[0-9a-f]{4}\)/i.test(label)) score += 50; // Camera USB/tích hợp thật luôn có VID:PID
    if (/integrated|user facing|webcam|hd camera|usb|acer|logitech|chicony|realtek|truevision|facetime/i.test(label)) score += 20;
    return score;
}

async function getOrderedCameraDevices() {
    const all = await navigator.mediaDevices.enumerateDevices();
    const videos = all.filter(d => d.kind === 'videoinput' && d.deviceId);
    const preferredId = APP_CONFIG?.cameraDeviceId || '';
    return videos.sort((a, b) => {
        if (preferredId) {
            if (a.deviceId === preferredId && b.deviceId !== preferredId) return -1;
            if (b.deviceId === preferredId && a.deviceId !== preferredId) return 1;
        }
        return scoreCameraDevice(b) - scoreCameraDevice(a);
    });
}

async function requestCameraStreamWithFallback() {
    let devices = [];
    try {
        devices = await getOrderedCameraDevices();
    } catch (e) {}

    const constraintCandidates = [];
    for (const d of devices) {
        constraintCandidates.push({
            label: d.label,
            constraints: { video: { deviceId: { exact: d.deviceId }, width: { ideal: 640 }, height: { ideal: 480 }, frameRate: { ideal: 30, max: 30 } }, audio: false }
        });
        constraintCandidates.push({
            label: d.label,
            constraints: { video: { deviceId: { exact: d.deviceId } }, audio: false }
        });
    }
    constraintCandidates.push({
        label: 'default-fallback',
        constraints: { video: true, audio: false }
    });

    let lastErr = null;
    for (const entry of constraintCandidates) {
        try {
            const stream = await navigator.mediaDevices.getUserMedia(entry.constraints);
            const activeLabel = stream.getVideoTracks()[0]?.label || entry.label || '';
            console.log('CAMERA SELECTED:', activeLabel);
            if (isVirtualCameraLabel(activeLabel)) {
                ipcRenderer.send('log-renderer-error', `CAMERA WARNING: Falling back to virtual camera "${activeLabel}"`);
            }
            return stream;
        } catch (err) {
            lastErr = err;
            if (err && (err.name === 'NotAllowedError' || err.name === 'PermissionDeniedError' || err.name === 'NotFoundError')) {
                throw err;
            }
        }
    }
    throw lastErr || new Error('Không thể khởi tạo nguồn video');
}

function waitForVideoReady(timeoutMs = 5000) {
    return new Promise((resolve, reject) => {
        if (video.readyState >= 2 && video.videoWidth > 0 && video.videoHeight > 0) {
            resolve();
            return;
        }
        let settled = false;
        const cleanup = () => {
            video.removeEventListener('loadedmetadata', onCheck);
            video.removeEventListener('playing', onCheck);
            video.removeEventListener('canplay', onCheck);
            clearInterval(poll);
            clearTimeout(timer);
        };
        const onCheck = () => {
            if (settled) return;
            if (video.readyState >= 2 && video.videoWidth > 0 && video.videoHeight > 0) {
                settled = true;
                cleanup();
                resolve();
            }
        };
        const poll = setInterval(onCheck, 80);
        const timer = setTimeout(() => {
            if (settled) return;
            settled = true;
            cleanup();
            reject(new Error('Timeout chờ khung hình từ camera (videoWidth = 0)'));
        }, timeoutMs);
        video.addEventListener('loadedmetadata', onCheck);
        video.addEventListener('playing', onCheck);
        video.addEventListener('canplay', onCheck);
    });
}

function formatCameraErrorMessage(err) {
    const name = err?.name || '';
    if (name === 'NotAllowedError' || name === 'PermissionDeniedError') {
        return 'Quyền truy cập Camera bị từ chối trong Windows Privacy hoặc Electron.';
    }
    if (name === 'NotReadableError' || name === 'TrackStartError') {
        return 'Camera đang bị ứng dụng khác (Windows Hello, Zoom, OBS...) chiếm dụng hoặc phần cứng bận.';
    }
    if (name === 'NotFoundError' || name === 'DevicesNotFoundError') {
        return 'Không tìm thấy thiết bị Camera nào được kết nối.';
    }
    if (name === 'OverconstrainedError') {
        return 'Camera không hỗ trợ độ phân giải/FPS yêu cầu.';
    }
    return 'Không thể khởi tạo camera. Vui lòng kiểm tra cáp hoặc quyền truy cập.';
}

async function initCamera(sessionId = scanSessionId, retries = 5, delayMs = 1000) {
    if (!navigator.mediaDevices || !navigator.mediaDevices.getUserMedia) {
        const err = new Error('Trình duyệt/Electron không hỗ trợ navigator.mediaDevices.getUserMedia');
        ipcRenderer.send('log-renderer-error', `CAMERA UNSUPPORTED: ${err.message}`);
        throw err;
    }

    while (true) {
        if (sessionId !== scanSessionId || !isProcessing) {
            throw new Error('Scan session cancelled');
        }
        try {
            stopCamera();
            const stream = await requestCameraStreamWithFallback();
            if (sessionId !== scanSessionId || !isProcessing) {
                stream.getTracks().forEach(t => t.stop());
                throw new Error('Scan session cancelled after getUserMedia');
            }
            cameraStream = stream;
            video.srcObject = cameraStream;
            await video.play().catch(() => {});
            await waitForVideoReady(5000);
            if (sessionId !== scanSessionId || !isProcessing) {
                stopCamera();
                throw new Error('Scan session cancelled after video ready');
            }
            return;
        } catch (err) {
            if (sessionId !== scanSessionId || !isProcessing) {
                stopCamera();
                throw err;
            }
            const errDetail = `${err?.name || 'Error'}: ${err?.message || err}`;
            console.error('CAMERA ERROR:', errDetail);
            ipcRenderer.send('log-renderer-error', `CAMERA ERROR (retriesLeft=${retries}): ${errDetail}`);

            if (retries > 0) {
                updateUIStatus(`ĐANG THỬ LẠI CAMERA (${retries})...`);
                retries--;
                await new Promise(r => setTimeout(r, delayMs));
                continue;
            }
            updateUIStatus('LỖI TRUY CẬP CAMERA!');
            showNotification('Lỗi Camera', `${formatCameraErrorMessage(err)}\n\nChi tiết: ${errDetail}`);
            throw err;
        }
    }
}

function stopCamera() {
    if (cameraStream) {
        try {
            cameraStream.getTracks().forEach(track => track.stop());
        } catch (e) {}
        cameraStream = null;
    }
    if (video && video.srcObject) {
        video.srcObject = null;
    }
}

// --- CAMERA OVERLAY HUD (HIỂN THỊ TRỰC TIẾP TRÊN VIDEO) ---
let trackedOval = null;

function clearCameraOverlay() {
    trackedOval = null;
    if (octx && overlayCanvas) {
        octx.clearRect(0, 0, overlayCanvas.width, overlayCanvas.height);
    }
}

function getOverlayColor(result) {
    if (!result) return '#00f2ff';
    if (result.status === 'spoofing_detected' || result.status === 'unknown' || result.status === 'duplicate_face') {
        return '#ff4444';
    }
    if (result.status === 'blink_required') return '#ffaa00';
    if (result.status === 'success' || result.status === 'sculpt_complete') return '#00ff88';
    return '#00f2ff';
}

function drawCameraOverlay(result) {
    if (!overlayCanvas || !octx) return;
    const cw = overlayCanvas.clientWidth || 600;
    const ch = overlayCanvas.clientHeight || 450;
    if (overlayCanvas.width !== cw || overlayCanvas.height !== ch) {
        overlayCanvas.width = cw;
        overlayCanvas.height = ch;
    }
    octx.clearRect(0, 0, cw, ch);
    if (!result) return;

    let color = result.oval_aligned && (result.status === 'verifying' || result.status === 'sculpting') ? '#00ff88' : getOverlayColor(result);
    let vignetteColor = 'rgba(0, 5, 12, 0.45)';
    if (result.flash_color === 'red') {
        vignetteColor = 'rgba(255, 24, 56, 0.92)';
        color = '#ff3b5c';
    } else if (result.flash_color === 'blue') {
        vignetteColor = 'rgba(24, 96, 255, 0.92)';
        color = '#3b8cff';
    }

    // --- AUTO-TRACK OVAL HUD (BÁM MẶT MỌI GÓC TRÊN CAMERA CỐ ĐỊNH) ---
    const ovalScale = result.oval_scale || 1.0;
    let targetCx = cw * 0.5;
    let targetCy = ch * 0.47;
    let targetRx = Math.min(cw * 0.23, ch * 0.28) * ovalScale;
    let targetRy = Math.min(ch * 0.36, targetRx * 1.38);

    const bbox = result.features?.bbox;
    if (Array.isArray(bbox) && bbox.length === 4) {
        const vw = video.videoWidth || 640;
        const vh = video.videoHeight || 480;
        const scale = Math.max(cw / vw, ch / vh);
        const drawnW = vw * scale;
        const drawnH = vh * scale;
        const offsetX = (cw - drawnW) / 2;
        const offsetY = (ch - drawnH) / 2;
        const bx1 = offsetX + bbox[0] * drawnW;
        const by1 = offsetY + bbox[1] * drawnH;
        const bx2 = offsetX + bbox[2] * drawnW;
        const by2 = offsetY + bbox[3] * drawnH;

        targetCx = Math.max(cw * 0.15, Math.min(cw * 0.85, (bx1 + bx2) * 0.5));
        targetCy = Math.max(ch * 0.18, Math.min(ch * 0.82, (by1 + by2) * 0.5));
        targetRx = Math.max(58, Math.min(cw * 0.36, (bx2 - bx1) * 0.58)) * ovalScale;
        targetRy = Math.max(78, Math.min(ch * 0.44, (by2 - by1) * 0.58)) * ovalScale;
    }

    if (!trackedOval) {
        trackedOval = { cx: targetCx, cy: targetCy, rx: targetRx, ry: targetRy };
    } else {
        const alpha = 0.35;
        trackedOval.cx += (targetCx - trackedOval.cx) * alpha;
        trackedOval.cy += (targetCy - trackedOval.cy) * alpha;
        trackedOval.rx += (targetRx - trackedOval.rx) * alpha;
        trackedOval.ry += (targetRy - trackedOval.ry) * alpha;
    }

    const cx = trackedOval.cx;
    const cy = trackedOval.cy;
    const rx = Math.min(cw * 0.42, trackedOval.rx);
    const ry = Math.min(ch * 0.44, trackedOval.ry);

    // Vùng ngoài Oval: tối nhẹ khi bình thường, hoặc phát sáng đỏ/xanh khi Screen Flash eKYC
    octx.save();
    octx.fillStyle = vignetteColor;
    octx.beginPath();
    octx.rect(0, 0, cw, ch);
    octx.ellipse(cx, cy, rx, ry, 0, 0, Math.PI * 2, true);
    octx.fill();

    // Viền Oval chuẩn eKYC
    octx.strokeStyle = 'rgba(255, 255, 255, 0.16)';
    octx.lineWidth = 3;
    octx.beginPath();
    octx.ellipse(cx, cy, rx, ry, 0, 0, Math.PI * 2);
    octx.stroke();

    // Vòng tiến độ quanh Oval
    const pct = Math.max(0, Math.min(100, result.progress || (result.status === 'success' ? 100 : 12))) / 100;
    octx.strokeStyle = color;
    octx.lineWidth = 4;
    octx.lineCap = 'round';
    octx.beginPath();
    octx.ellipse(cx, cy, rx, ry, 0, -Math.PI / 2, -Math.PI / 2 + Math.PI * 2 * pct);
    octx.stroke();

    // Nhãn hướng dẫn ngắn gọn PHÍA TRÊN Oval (không bao giờ che mặt)
    let label = 'NHÌN THẲNG VÀO KHUNG';
    if (isRegistering) {
        label = result.reg_label || `ĐANG ĐĂNG KÝ • ${result.progress || 0}%`;
    } else if (result.status === 'spoofing_detected') {
        label = 'PHÁT HIỆN GIẢ MẠO';
    } else if (result.status === 'unknown') {
        label = `KHÔNG KHỚP${result.similarity ? ' • ' + result.similarity.toFixed(1) + '%' : ''}`;
    } else if (result.status === 'blink_required') {
        label = result.challenge_label || 'CHỚP MẮT';
    } else if (result.status === 'success') {
        label = `${(result.match || 'USER').toUpperCase()} • ${result.similarity ? result.similarity.toFixed(1) + '%' : 'OK'}`;
    } else if (result.oval_aligned) {
        label = 'GIỮ YÊN...';
    }

    octx.font = 'bold 12px Orbitron, sans-serif';
    const textW = octx.measureText(label).width;
    const padX = 12;
    const badgeW = textW + padX * 2;
    const badgeH = 24;
    const badgeX = Math.max(8, Math.min(cw - badgeW - 8, cx - badgeW / 2));
    const badgeY = Math.max(10, cy - ry - badgeH - 10);

    octx.fillStyle = 'rgba(5, 10, 15, 0.85)';
    octx.fillRect(badgeX, badgeY, badgeW, badgeH);
    octx.strokeStyle = color;
    octx.lineWidth = 1.2;
    octx.strokeRect(badgeX, badgeY, badgeW, badgeH);
    octx.fillStyle = color;
    octx.fillText(label, badgeX + padX, badgeY + 16);
    octx.restore();
}

// --- SKETCHING LOGIC V2.3.4 (PRO MASTER) ---
function drawFaceSketch(result) {
    if (!sctx || !sculptorCanvas || !result || !result.features) return;
    const f = result.features;
    const alpha = isRegistering ? 1.0 : 0.6;
    const cw = sculptorCanvas.width;
    const ch = sculptorCanvas.height;

    // --- ASPECT RATIO COMPENSATION v2.5.1 ---
    const vw = video.videoWidth || 480;
    const vh = video.videoHeight || 360;
    const vAR = vw / vh;
    const cAR = cw / ch;

    let targetW, targetH, offsetX = 0, offsetY = 0;
    if (vAR > cAR) {
        targetW = cw;
        targetH = cw / vAR;
        offsetY = (ch - targetH) / 2;
    } else {
        targetH = ch;
        targetW = ch * vAR;
        offsetX = (cw - targetW) / 2;
    }

    const mapX = (x) => offsetX + x * targetW;
    const mapY = (y) => offsetY + y * targetH;

    sctx.clearRect(0, 0, cw, ch);
    sctx.strokeStyle = `rgba(0, 242, 255, ${alpha})`;
    sctx.lineWidth = 1.5;
    sctx.lineCap = 'round';

    const drawPrecisePath = (ctx, pts, close = false) => {
        if (!pts || pts.length < 2) return;
        ctx.beginPath();
        ctx.moveTo(mapX(pts[0][0]), mapY(pts[0][1]));
        for (let i = 1; i < pts.length; i++) {
            ctx.lineTo(mapX(pts[i][0]), mapY(pts[i][1]));
        }
        if (close) ctx.closePath();
        ctx.stroke();
    };

    if (f.silhouette) drawPrecisePath(sctx, f.silhouette, true);
    if (f.left_eye) drawPrecisePath(sctx, f.left_eye, true);
    if (f.right_eye) drawPrecisePath(sctx, f.right_eye, true);

    // Vẽ Môi (v4.2.4: Tắt hoàn toàn nếu bị che khuất ở cả 2 chế độ)
    const isOccluded = (f.occlusion && f.occlusion.mouth) || (result.occlusion && result.occlusion.mouth) || result.cleanroom_mode;
    if (f.lips && !isOccluded) {
        drawPrecisePath(sctx, f.lips, true);
    }

    if (f.brows) {
        if (f.brows.left) drawPrecisePath(sctx, f.brows.left, false);
        if (f.brows.right) drawPrecisePath(sctx, f.brows.right, false);
    }
    if (f.bridge) drawPrecisePath(sctx, f.bridge, false);

    // Iris Tracking (v4.0)
    if (f.iris) {
        sctx.lineWidth = 1;
        sctx.strokeStyle = "rgba(0, 242, 255, 0.8)";
        if (f.iris.left) drawPrecisePath(sctx, f.iris.left, true);
        if (f.iris.right) drawPrecisePath(sctx, f.iris.right, true);
    }

    // Bio-Mesh Lưới (v4.0)
    if (f.mesh) {
        sctx.lineWidth = 0.5;
        sctx.strokeStyle = `rgba(0, 242, 255, ${alpha * 0.3})`;
        if (f.mesh.horizontal) drawPrecisePath(sctx, f.mesh.horizontal, false);
        if (f.mesh.vertical) drawPrecisePath(sctx, f.mesh.vertical, false);
    }

    if (f.bio) updateBioOverlay(f.bio);

    // Laser Quét (clamp để không bay ra khỏi canvas khi nghiêng đầu)
    const normPitch = Math.max(0.05, Math.min(0.95, (result.pitch || 0) / 50 + 0.5));
    const laserY = mapY(normPitch);
    sctx.shadowBlur = 10;
    sctx.shadowColor = "#00f2ff";
    sctx.fillStyle = "rgba(0, 242, 255, 0.4)";
    sctx.fillRect(0, laserY, cw, 2);
    sctx.shadowBlur = 0;
}

// (Hàm drawPath cũ xóa - đã tích hợp vào drawPrecisePath bên trong drawFaceSketch v2.5.1)

function updateBioOverlay(bio) {
    const overlay = document.getElementById('bio-overlay');
    if (!overlay) return;
    overlay.innerHTML = `
        <div class="bio-stat"><span>BPM:</span> <span class="pulse-text">${bio.bpm}</span></div>
        <div class="bio-stat"><span>DEPTH:</span> <span>${bio.depth}mm</span></div>
        <div class="bio-stat"><span>SKIN:</span> <span style="color:${bio.skin}; text-shadow: 0 0 5px ${bio.skin}">${bio.skin}</span></div>
        <div class="bio-stat"><span>FOCUS:</span> <span>${Math.round(bio.focus * 100)}%</span></div>
    `;
    overlay.style.borderLeftColor = bio.skin;
}

// --- LIVENESS HUD v6.0 ---
function updateLivenessHUD(liveness) {
    let overlay = document.getElementById('liveness-overlay');
    if (!overlay) {
        overlay = document.createElement('div');
        overlay.id = 'liveness-overlay';
        overlay.className = 'liveness-overlay';
        const bioOverlay = document.getElementById('bio-overlay');
        if (bioOverlay && bioOverlay.parentNode) {
            bioOverlay.parentNode.insertBefore(overlay, bioOverlay.nextSibling);
        } else {
            document.body.appendChild(overlay);
        }
    }
    
    const scoreColor = liveness.liveness_score >= 0.5 ? '#00ff88' : liveness.liveness_score >= 0.3 ? '#ffcc00' : '#ff4444';
    const blinkIcon = liveness.blink_ok ? '✅' : '⏳';
    
    overlay.style.display = 'flex';
    overlay.innerHTML = `
        <div class="bio-stat"><span>LIVE:</span> <span style="color:${scoreColor}; text-shadow: 0 0 5px ${scoreColor}">${Math.round(liveness.liveness_score * 100)}%</span></div>
        <div class="bio-stat"><span>BLINK:</span> <span>${blinkIcon} ${liveness.blink_count || 0}</span></div>
        <div class="bio-stat"><span>EAR:</span> <span>${liveness.ear || '—'}</span></div>
    `;
}

function hideLivenessHUD() {
    const overlay = document.getElementById('liveness-overlay');
    if (overlay) {
        overlay.style.display = 'none';
        overlay.innerHTML = '';
    }
}

// --- SCANNING SYSTEM ---
async function startScan(mode, faceName = "") {
    const mySessionId = ++scanSessionId;
    isProcessing = true;
    pythonProcessing = false;
    isRegistering = (mode === 'register');
    currentRegisteringName = faceName;
    currentFPS = 10;

    if (frameTimer) { clearTimeout(frameTimer); frameTimer = null; }
    if (pythonWatchdog) { clearTimeout(pythonWatchdog); pythonWatchdog = null; }
    clearInterval(rouletteInterval);
    rouletteInterval = null;
    
    // Reset UI v4.0 HUD
    scanProgress = 0;
    if (progressBar) progressBar.style.width = '0%';
    if (completionText) completionText.innerText = '0%';
    const symEl = document.getElementById('symmetry-status');
    if (symEl) symEl.innerText = 'STANDBY';
    const pipTag = document.querySelector('.pip-tag');
    if (pipTag) pipTag.innerText = isRegistering ? '3D RECONSTRUCTION' : 'IDENTITY MATCH';

    clearCameraOverlay();
    if (sctx) sctx.clearRect(0, 0, sculptorCanvas.width, sculptorCanvas.height);
    if (sculptorCanvas) sculptorCanvas.style.boxShadow = '';
    hideLivenessHUD();
    
    // Dọn dẹp ảnh đối soát cũ (v4.0.1)
    const oldProfileImg = document.getElementById('profile-match-img');
    const oldNameBadge = document.getElementById('match-name-badge');
    if (oldProfileImg) oldProfileImg.src = "";
    if (oldNameBadge) {
        oldNameBadge.innerText = "SEARCHING...";
        oldNameBadge.classList.add('searching-blink');
    }
    scanScreen.classList.remove('matching', 'spoofing-alert', 'blink-prompt');
    
    // FACE ROULETTE INIT (v4.1)
    if (!isRegistering) {
        startFaceRoulette();
    }
    
    // HUD Mode Toggling
    scanScreen.classList.add('active');
    scanScreen.classList.remove('register-mode', 'detect-mode');
    scanScreen.classList.add(isRegistering ? 'register-mode' : 'detect-mode');
    
    lockScreen.classList.remove('active');
    updateUIStatus(isRegistering ? "ĐANG MỞ CAMERA..." : (pythonReady ? "ĐANG MỞ CAMERA..." : "ĐANG KHỞI ĐỘNG CAMERA & AI..."));

    // Đánh thức AI Engine song song trong lúc mở phần cứng camera
    ipcRenderer.send('reset-scan');
    ipcRenderer.send('start-scanning');
    ipcRenderer.send('get-ai-status');
    document.body.classList.add('performance-mode');

    // Tự động dừng quét sau 60 giây để bảo vệ CPU (v4.5.0)
    clearTimeout(scanTimeout);
    scanTimeout = setTimeout(() => {
        if (isProcessing && scanSessionId === mySessionId) {
            stopScan();
            showNotification("HẾT THỜI GIAN", "Hệ thống tự động dừng quét khuôn mặt để tiết kiệm năng lượng.");
        }
    }, 60000);
    
    try {
        await initCamera(mySessionId);
        if (mySessionId !== scanSessionId || !isProcessing) return;
        updateUIStatus(pythonReady ? (isRegistering ? "ĐANG PHÁC THẢO..." : "ĐANG QUÉT KHUÔN MẶT...") : "ĐANG KHỞI TẠO AI...");
        if (pythonReady) triggerNextFrame(50);
    } catch (e) {
        if (mySessionId === scanSessionId && isProcessing) {
            stopScan();
        }
    }
}

function stopScan() {
    scanSessionId++;
    isProcessing = false;
    pythonProcessing = false;

    if (frameTimer) { clearTimeout(frameTimer); frameTimer = null; }
    if (pythonWatchdog) { clearTimeout(pythonWatchdog); pythonWatchdog = null; }
    clearInterval(rouletteInterval);
    rouletteInterval = null;
    clearTimeout(scanTimeout);
    scanTimeout = null;

    stopCamera();
    
    scanScreen.classList.remove('active', 'register-mode', 'detect-mode', 'matching', 'spoofing-alert', 'blink-prompt');
    lockScreen.classList.add('active');
    clearCameraOverlay();
    if (sctx && sculptorCanvas) sctx.clearRect(0, 0, sculptorCanvas.width, sculptorCanvas.height);
    if (sculptorCanvas) sculptorCanvas.style.boxShadow = '';
    hideLivenessHUD();

    // Giải phóng bộ nhớ tạm canvas & ảnh
    if (sharedScanCanvas) {
        sharedScanCanvas.width = 0;
        sharedScanCanvas.height = 0;
    }
    profilePool = [];

    // --- OPTIMIZATION v4.5.0 ---
    ipcRenderer.send('reset-scan');
    ipcRenderer.send('stop-scanning');
    document.body.classList.remove('performance-mode');
}

// --- FACE ROULETTE ENGINE v4.1 ---
function startFaceRoulette() {
    profilePool = [];
    const imgEl = document.getElementById('profile-match-img');
    const pipPanel = document.querySelector('.floating-pip-panel');
    const faces = getFaces();
    const profileDir = path.join(USER_DATA_PATH, 'profiles');
    
    // Nạp tất cả ảnh hồ sơ có sẵn
    faces.forEach(f => {
        if (f.thumbnail) {
            const tPath = path.join(profileDir, f.thumbnail);
            if (fs.existsSync(tPath)) {
                try {
                    const b64 = fs.readFileSync(tPath, 'base64');
                    profilePool.push(`data:image/jpeg;base64,${b64}`);
                } catch(e) {}
            }
        }
    });

    if (profilePool.length === 0) {
        if (imgEl) imgEl.src = ""; // Hoặc ảnh placeholder nếu có
        return;
    }

    // Nếu chỉ có 1 người, thêm một ảnh "Bóng đen" để tạo hiệu ứng chạy (v4.1.2)
    if (profilePool.length === 1) {
        profilePool.push("assets/user_silhouette.png"); 
    }

    let idx = 0;
    if (pipPanel) pipPanel.classList.add('roulette-active');

    clearInterval(rouletteInterval);
    rouletteInterval = setInterval(() => {
        if (!isProcessing || isRegistering) {
            clearInterval(rouletteInterval);
            if (pipPanel) pipPanel.classList.remove('roulette-active');
            return;
        }
        
        // Chỉ quay khi chưa tìm thấy mục tiêu (chưa có lớp matching)
        if (!scanScreen.classList.contains('matching')) {
            imgEl.src = profilePool[idx];
            idx = (idx + 1) % profilePool.length;
        } else {
            if (pipPanel) pipPanel.classList.remove('roulette-active');
            clearInterval(rouletteInterval);
        }
    }, 100);
}

function updateUIStatus(msg) {
    if (scanStatusMsg) scanStatusMsg.innerText = msg;
}

function triggerNextFrame(delay = -1) {
    if (!isProcessing || !pythonReady) return;
    
    // Nếu delay không được set thủ công, dùng FPS linh hoạt (v4.2.0)
    const finalDelay = delay > 0 ? delay : (1000 / currentFPS);
    if (frameTimer) clearTimeout(frameTimer);
    
    frameTimer = setTimeout(() => {
        frameTimer = null;
        if (isProcessing && !pythonProcessing) sendFrameToPython();
    }, finalDelay);
}

// Dùng chung một bảng vẽ (Shared Canvas) để tránh rò rỉ bộ nhớ JS (UI Lag Fix v3.1.5)
let sharedScanCanvas = null; 
let sharedScanCtx = null;

function sendFrameToPython() {
    if (!isProcessing || !pythonReady) return;
    if (!video || !video.videoWidth || !video.videoHeight || video.readyState < 2) {
        // Không được return im lặng gây deadlock: lên lịch thử lại cho tới khi camera có frame
        triggerNextFrame(150);
        return;
    }
    pythonProcessing = true;
    if (pythonWatchdog) clearTimeout(pythonWatchdog);
    pythonWatchdog = setTimeout(() => {
        if (isProcessing && pythonProcessing) {
            pythonProcessing = false;
            triggerNextFrame(200);
        }
    }, 8000);
    
    const targetWidth = 480;
    const scale = targetWidth / video.videoWidth;
    const targetHeight = Math.round(video.videoHeight * scale);
    
    if (!sharedScanCanvas) {
        sharedScanCanvas = document.createElement('canvas');
        sharedScanCtx = sharedScanCanvas.getContext('2d', { willReadFrequently: true });
    }
    
    // Cập nhật lại kích thước nếu thay đổi
    if (sharedScanCanvas.width !== targetWidth || sharedScanCanvas.height !== targetHeight) {
        sharedScanCanvas.width = targetWidth; 
        sharedScanCanvas.height = targetHeight;
    }

    // Xóa bản vẽ cũ, xoay để chống ngược (mirror) và vẽ ảnh mới
    sharedScanCtx.save();
    sharedScanCtx.translate(sharedScanCanvas.width, 0); 
    sharedScanCtx.scale(-1, 1);
    sharedScanCtx.drawImage(video, 0, 0, targetWidth, targetHeight);
    sharedScanCtx.restore();
    
    ipcRenderer.send('process-image', {
        mode: isRegistering ? 'register' : 'detect',
        image_data: sharedScanCanvas.toDataURL('image/jpeg', 0.75), // Fast IPC + sharp enough for LBP/FFT & ResNet
        faceName: currentRegisteringName,
        user_data_path: USER_DATA_PATH
    });
}

ipcRenderer.on('python-status', (event, { ready }) => {
    pythonReady = !!ready;
    if (pythonReady && isProcessing) {
        updateUIStatus(isRegistering ? "ĐANG PHÁC THẢO..." : "ĐANG QUÉT KHUÔN MẶT...");
        if (!pythonProcessing) triggerNextFrame(50);
    }
});

ipcRenderer.on('python-result', (event, result) => {
    pythonProcessing = false;
    if (pythonWatchdog) {
        clearTimeout(pythonWatchdog);
        pythonWatchdog = null;
    }

    if (!result) {
        if (isProcessing) triggerNextFrame();
        return;
    }

    if (result.status === "reset_ok" || result.status === "shutdown_ok") {
        return;
    }

    if (result.status === "runtime_recovering") {
        updateUIStatus(result.detail || "ĐANG KHÔI PHỤC AI RUNTIME...");
        return;
    }

    if (result.status === "ai_missing") {
        showNotification("LỖI AI RUNTIME", result.detail || "Không tìm thấy AI Runtime.");
        stopScan();
        return;
    }

    if (result.status === "READY") {
        pythonReady = true;
        updateUIStatus(isRegistering ? "KIỂM TRA LUỒNG AI..." : "ĐANG QUÉT KHUÔN MẶT...");
        if (isProcessing) {
            triggerNextFrame(50); // Bắt đầu gửi frame ngay lập tức khi AI sẵn sàng!
        }
        return;
    }

    // Xử lý no_face ở ngoài if (result.success) vì Python trả success: false
    if (result.status === "no_face") {
        currentFPS = 5;
        clearCameraOverlay();
        if (sctx && sculptorCanvas) sctx.clearRect(0, 0, sculptorCanvas.width, sculptorCanvas.height);
        scanScreen.classList.remove('spoofing-alert', 'blink-prompt');
        const symEl = document.getElementById('symmetry-status');
        if (symEl) symEl.innerText = 'NO FACE';
        if (!isRegistering) {
            if (progressBar) progressBar.style.width = '0%';
            if (completionText) completionText.innerText = '0%';
        }
        updateUIStatus("KHÔNG TÌM THẤY KHUÔN MẶT — HÃY NHÌN VÀO CAMERA");
        if (isProcessing) triggerNextFrame();
        return;
    }

    if (isProcessing) triggerNextFrame(); // Dùng Dynamic Delay mặc định (v4.2.0)
    
    if (result.success) {
        if (result.features) {
            drawCameraOverlay(result);
            if (isRegistering) drawFaceSketch(result);
        }

        const symEl = document.getElementById('symmetry-status');
        if (symEl && typeof result.pitch === 'number') {
            symEl.innerText = Math.abs(result.pitch) < 12 ? 'CENTERED' : 'ADJUST HEAD';
        }

        // --- DYNAMIC AI TURBO MODE v4.2.0 + ANTI-SPOOFING v6.0 ---
        if (result.candidate_valid || result.status === "verifying" || result.status === "blink_required" || result.status === "sculpting") {
            currentFPS = 24; 
        } else if (result.status === "spoofing_detected") {
            currentFPS = 5; // Giảm FPS khi phát hiện spoofing
        } else {
            currentFPS = 10;
        }

        // --- LIVENESS HUD UPDATE v6.0 ---
        if (result.liveness && !isRegistering) {
            updateLivenessHUD(result.liveness);
        }

        if (result.status === "sculpting") {
            scanProgress = result.progress || 0;
            if (progressBar) progressBar.style.width = `${scanProgress}%`;
            if (completionText) completionText.innerText = `${scanProgress}%`;
            
            let statusPrefix = "";
            if (result.cleanroom_mode) statusPrefix = "[PHÒNG SẠCH - OPTICS v5.0] ";
            else if (result.mask_detected) statusPrefix = "[CHẾ ĐỘ CHE KHUẤT] ";
            
            updateUIStatus(statusPrefix + (isRegistering ? (result.detail || `ĐANG PHÁC THẢO: ${scanProgress}%`) : "ĐANG ĐỊNH VỊ KHUÔN MẶT..."));
            scanScreen.classList.remove('spoofing-alert', 'blink-prompt');
        } else if (result.status === "spoofing_detected") {
            // --- ANTI-SPOOFING: PHÁT HIỆN GIẢ MẠO v6.0 ---
            updateUIStatus(result.detail || "⚠️ PHÁT HIỆN GIẢ MẠO!");
            scanScreen.classList.add('spoofing-alert');
            scanScreen.classList.remove('blink-prompt', 'matching');
            
            if (progressBar) progressBar.style.width = '0%';
            if (completionText) completionText.innerText = '⚠️';
            
            // Reset roulette
            if (rouletteInterval) {
                clearInterval(rouletteInterval);
                rouletteInterval = null;
            }
            const badge = document.getElementById('match-name-badge');
            if (badge) {
                badge.innerText = "⚠️ GIẢ MẠO";
                badge.classList.remove('searching-blink');
            }
        } else if (result.status === "blink_required") {
            // --- ANTI-SPOOFING: YÊU CẦU CHỚP MẮT v6.0 ---
            updateUIStatus(result.detail || "👁️ VUI LÒNG CHỚP MẮT ĐỂ XÁC NHẬN");
            scanScreen.classList.add('blink-prompt');
            scanScreen.classList.remove('spoofing-alert');
            
            const chLabel = result.challenge_label || 'CHỚP MẮT';
            const chIcon = result.flash_color ? '💡' : (result.challenge_type === 'turn_left' ? '⬅️' : (result.challenge_type === 'turn_right' ? '➡️' : '👁️'));
            if (progressBar) progressBar.style.width = (result.progress || 0) + '%';
            if (completionText) completionText.innerText = chIcon;
            
            // Hiển thị profile nếu có
            if (result.profile_img) {
                if (rouletteInterval) {
                    clearInterval(rouletteInterval);
                    rouletteInterval = null;
                }
                const imgEl = document.getElementById('profile-match-img');
                const badge = document.getElementById('match-name-badge');
                if (imgEl && result.profile_img) imgEl.src = `data:image/jpeg;base64,${result.profile_img}`;
                if (badge) {
                    badge.innerText = result.match ? `${chIcon} ${result.match.toUpperCase()} (${chLabel})` : `${chIcon} ${chLabel}`;
                    badge.classList.remove('searching-blink');
                }
                scanScreen.classList.add('matching');
            }
        } else if (result.status === "verifying") {
            updateUIStatus(result.detail || "ĐANG XÁC THỰC BẢO MẬT...");
            if (progressBar) progressBar.style.width = (result.progress || 0) + '%';
            if (completionText) completionText.innerText = (result.progress || 0) + '%';
            scanScreen.classList.remove('spoofing-alert', 'blink-prompt');
            
            // Chỉ hiển thị danh tính khi ứng viên thực sự đạt ngưỡng hợp lệ (tránh nhận nhầm người lạ)
            if (result.candidate_valid && result.match && result.profile_img) {
                if (rouletteInterval) {
                    clearInterval(rouletteInterval);
                    rouletteInterval = null;
                }
                
                const imgEl = document.getElementById('profile-match-img');
                const badge = document.getElementById('match-name-badge');
                if (imgEl) imgEl.src = `data:image/jpeg;base64,${result.profile_img}`;
                if (badge) {
                    badge.innerText = result.match.toUpperCase();
                    badge.classList.remove('searching-blink');
                }
                scanScreen.classList.add('matching');
            } else {
                if (scanScreen.classList.contains('matching')) {
                    scanScreen.classList.remove('matching');
                    const badge = document.getElementById('match-name-badge');
                    if (badge) {
                        badge.innerText = "SEARCHING...";
                        badge.classList.add('searching-blink');
                    }
                    if (isProcessing && !isRegistering && !rouletteInterval) startFaceRoulette();
                }
            }
        } else if (result.status === "sculpt_complete") {
            showNotification("ĐĂNG KÝ THÀNH CÔNG", "Dữ liệu khuôn mặt đã được lưu trữ an toàn.");
            stopScan();
        } else if (result.status === "success" || result.status === "unknown") {
            scanScreen.classList.remove('spoofing-alert', 'blink-prompt');
            if (result.status === "success") {
                scanSessionId++;
                isProcessing = false;
                if (frameTimer) { clearTimeout(frameTimer); frameTimer = null; }
                if (pythonWatchdog) { clearTimeout(pythonWatchdog); pythonWatchdog = null; }
                clearTimeout(scanTimeout);
                clearInterval(rouletteInterval);
                rouletteInterval = null;
                stopCamera();
                const welcomeName = result.match ? result.match.toUpperCase() : "MASTER";
                const isStrict = result.security_level === "STRICT";
                
                ipcRenderer.send('record-unlock-history', welcomeName);
                
                updateUIStatus(`XIN CHÀO: ${welcomeName}!`);
                if (progressBar) progressBar.style.width = '100%';
                if (completionText) completionText.innerText = '100%';
                if (symEl) symEl.innerText = 'VERIFIED';

                const imgEl = document.getElementById('profile-match-img');
                const badge = document.getElementById('match-name-badge');
                if (imgEl && result.profile_img) imgEl.src = `data:image/jpeg;base64,${result.profile_img}`;
                if (badge) {
                    badge.innerText = welcomeName;
                    badge.classList.remove('searching-blink');
                }
                scanScreen.classList.add('matching');
                
                const livenessMsg = result.liveness ? ` | Liveness: ${Math.round((result.liveness.liveness_score || 0) * 100)}%` : '';
                showNotification(
                    isStrict ? "XÁC THỰC BẢO MẬT CAO" : "XÁC THỰC THÀNH CÔNG", 
                    `Chào mừng trở lại, ${welcomeName}! ${isStrict ? 'Hệ thống đã nhận diện xuyên lớp phụ kiện.' : 'Hệ thống đã mở khóa.'}${livenessMsg}`
                );
                
                setTimeout(() => {
                    ipcRenderer.send('unlock-success');
                    closeModal('notification-modal');
                }, 1800);
            } else {
                updateUIStatus(result.occlusion ? "KẾT QUẢ KHÔNG ĐỦ TIN CẬY - VUI LÒNG THÁO MẶT NẠ" : (result.detail || "KHÔNG XÁC ĐỊNH - TỪ CHỐI"));
                if (progressBar) progressBar.style.width = '0%';
                if (completionText) completionText.innerText = '0%';
                
                // RESET HUD SEARCHING STATE (v4.4.3)
                if (scanScreen.classList.contains('matching')) {
                    scanScreen.classList.remove('matching');
                    const badge = document.getElementById('match-name-badge');
                    if (badge) {
                        badge.innerText = "SEARCHING...";
                        badge.classList.add('searching-blink');
                    }
                    if (isProcessing && !isRegistering) startFaceRoulette();
                }
            }
        }
    } else {
        if (result.status === "duplicate_face") {
            showNotification("LỖI ĐĂNG KÝ", `Khuôn mặt này đã tồn tại dưới tên: ${result.match}`);
            stopScan();
        }
    }
});

// --- UI EVENT HANDLERS ---
function getFaces() {
    const jsonPath = path.join(USER_DATA_PATH, 'faces_v2.json');
    if (fs.existsSync(jsonPath)) {
        try { return JSON.parse(fs.readFileSync(jsonPath, 'utf8')); } catch(e) { return []; }
    }
    return [];
}

document.getElementById('unlock-btn').addEventListener('click', () => {
    if (getFaces().length > 0) startScan('detect');
    else showNotification("CHƯA CÓ DỮ LIỆU", "Vui lòng 'Đăng Kí' khuôn mặt trước.");
});

document.getElementById('register-btn').addEventListener('click', () => {
    currentAuthAction = 'register';
    openModal('password-modal');
});

document.getElementById('settings-btn').addEventListener('click', () => {
    currentAuthAction = 'settings';
    openModal('password-modal');
});

// --- PASSWORD VERIFICATION v3.1.2 (IPC SECURE) ---
document.getElementById('verify-pass-btn').addEventListener('click', () => {
    const pass = document.getElementById('admin-pass').value;
    const errorMsg = document.getElementById('error-msg');
    errorMsg.innerText = ""; 

    // Gửi yêu cầu xác thực về Main Process (v3.1.2)
    ipcRenderer.send('verify-password', { password: pass, type: currentAuthAction === 'register' ? 'secret' : 'admin' });
});

ipcRenderer.on('verify-password-result', (event, { isValid, type }) => {
    const errorMsg = document.getElementById('error-msg');
    if (isValid) {
        closeModal('password-modal');
        if (type === 'secret') {
            openModal('naming-modal');
        } else {
            if (currentAuthAction === 'settings') loadAndShowFaceList();
            else if (currentAuthAction === 'exit') {
                ipcRenderer.send('record-unlock-history', "Mở bằng Mật khẩu (Admin)");
                ipcRenderer.send('exit-app-verified');
            }
        }
    } else {
        errorMsg.innerText = type === 'secret' ? "Mật mã USER không chính xác!" : "Mật mã ADMIN không chính xác!";
    }
});

document.getElementById('save-face-btn').addEventListener('click', () => {
    const name = document.getElementById('face-name-input').value.trim();
    if (!name) return;
    const existing = getFaces();
    if (existing.some(f => f.name.toLowerCase() === name.toLowerCase())) {
        document.getElementById('naming-error').innerText = "Tên này đã tồn tại!";
        return;
    }
    closeModal('naming-modal'); 
    startScan('register', name); 
});

async function populateCameraDropdown() {
    const selectEl = document.getElementById('camera-device-select');
    if (!selectEl || !navigator.mediaDevices?.enumerateDevices) return;
    try {
        const devices = (await navigator.mediaDevices.enumerateDevices()).filter(d => d.kind === 'videoinput');
        selectEl.innerHTML = '<option value="">Tự động (Ưu tiên Camera thật)</option>';
        devices.forEach((d, idx) => {
            const opt = document.createElement('option');
            opt.value = d.deviceId;
            const rawLabel = d.label || `Camera #${idx + 1}`;
            const tag = isVirtualCameraLabel(rawLabel) ? '[Camera ảo]' : '[Camera thật]';
            opt.textContent = `${tag} ${rawLabel}`;
            selectEl.appendChild(opt);
        });
        selectEl.value = APP_CONFIG?.cameraDeviceId || '';
    } catch (e) {}
}

function loadAndShowFaceList() {
    const list = document.getElementById('face-list');
    list.innerHTML = "";
    const faces = getFaces();
    faces.forEach(f => {
        const item = document.createElement('div');
        item.className = 'face-item';
        item.innerHTML = `<span>${f.name}</span><button class="delete-btn" onclick="askDeleteFace('${f.id}')">Xóa</button>`;
        list.appendChild(item);
    });
    populateCameraDropdown();
    openModal('management-modal');
}

function saveAdvancedSettings() {
    const newAdmin = document.getElementById('new-admin-pass').value;
    const newSecret = document.getElementById('new-secret-pass').value;
    const autoLockTimer = parseInt(document.getElementById('auto-lock-timer').value, 10);
    const ecoCheckbox = document.getElementById('eco-mode-toggle');
    const cameraSelect = document.getElementById('camera-device-select');
    
    const updates = {};
    if (newAdmin) updates.adminPass = newAdmin;
    if (newSecret) updates.secretPass = newSecret;
    updates.autoLockTimer = autoLockTimer;
    if (ecoCheckbox) updates.ecoMode = ecoCheckbox.checked;
    if (cameraSelect) updates.cameraDeviceId = cameraSelect.value || '';
    
    if (Object.keys(updates).length > 0) {
        ipcRenderer.send('update-config', updates);
        APP_CONFIG = { ...APP_CONFIG, ...updates };
        const msgEl = document.getElementById('settings-msg');
        if (msgEl) {
            msgEl.innerText = "Đã lưu cài đặt!";
            setTimeout(() => { msgEl.innerText = ""; }, 3000);
        }
    }
}

window.askDeleteFace = (id) => {
    window.pendingDeleteId = id;
    const face = getFaces().find(f => f.id === id);
    document.getElementById('confirm-modal-msg').innerText = `Bạn có chắc muốn xóa khuôn mặt "${face ? face.name : 'này'}"?`;
    openModal('confirmation-modal');
};

function executeDeleteFace(id) {
    const jsonPath = path.join(USER_DATA_PATH, 'faces_v2.json');
    let faces = getFaces().filter(f => f.id !== id);
    fs.writeFileSync(jsonPath, JSON.stringify(faces, null, 4));
    loadAndShowFaceList();
}

function openModal(id) { 
    const m = document.getElementById(id); 
    if (!m) return;
    m.classList.add('active'); 
    const inputs = m.querySelectorAll('input');
    // XÓA TRẮNG TOÀN BỘ Ô NHẬP LIỆU (v3.1.0)
    inputs.forEach(i => { i.value = ''; }); 
    
    // XÓA THÔNG BÁO CŨ NẾU LÀ MODAL CÀI ĐẶT (v4.2.1)
    if (id === 'management-modal') {
        const msgEl = document.getElementById('settings-msg');
        if (msgEl) msgEl.innerText = "";
    }

    if (inputs.length > 0) inputs[0].focus();
}

function closeModal(id) { 
    const m = document.getElementById(id); m?.classList.remove('active'); 
}

function showNotification(title, msg) {
    document.getElementById('notification-msg').innerText = msg;
    openModal('notification-modal');
}

function loadSettings() { ipcRenderer.send('get-user-data-path'); }
ipcRenderer.on('user-data-path', (event, p, config) => { 
    USER_DATA_PATH = p; 
    if (config) {
        APP_CONFIG = config; 
        if (config.autoLockTimer !== undefined) {
            const timerSelect = document.getElementById('auto-lock-timer');
            if (timerSelect) timerSelect.value = config.autoLockTimer;
        }
        if (config.ecoMode !== undefined) {
            const ecoCheckbox = document.getElementById('eco-mode-toggle');
            if (ecoCheckbox) ecoCheckbox.checked = config.ecoMode;
        }
        if (config.cameraDeviceId !== undefined) {
            const cameraSelect = document.getElementById('camera-device-select');
            if (cameraSelect) cameraSelect.value = config.cameraDeviceId;
        }
    }
});

// KHÔI PHỤC IPC PHÍM TẮT (v2.3.2.2)
ipcRenderer.on('request-exit-pass', () => {
    stopScan(); // DỪNG QUÉT KHI YÊU CẦU THOÁT (v2.3.4.9)
    currentAuthAction = 'exit';
    document.getElementById('modal-title').innerText = "XÁC NHẬN THOÁT";
    openModal('password-modal');
});

ipcRenderer.on('app-locked', () => { 
    isLocked = true; 
    document.body.classList.remove('app-unlocked');
    startClock();
    stopScan(); // DỌN DẸP TOÀN BỘ TRẠNG THÁI QUÉT (v2.3.4.8)
    if (progressBar) progressBar.style.width = '0%';
    if (completionText) completionText.innerText = '0%';
    updateUIStatus("HỆ THỐNG ĐÃ KHÓA");
    lockScreen.classList.add('active'); 
    scanScreen.classList.remove('active');
});
ipcRenderer.on('app-unlocked', () => { 
    isLocked = false; 
    document.body.classList.add('app-unlocked');
    stopClock();
    stopScan();
    lockScreen.classList.remove('active'); 
});

// --- AUTO UPDATE UI HANDLERS v2.6.0 ---
let updateUrl = "";

ipcRenderer.on('update-available', (event, info) => {
    stopScan(); // DỪNG QUÉT CAMERA KHI PHÁT HIỆN CẬP NHẬT (v3.1.0)
    updateUrl = info.downloadUrl;
    document.getElementById('update-version-text').innerText = `⚡ Phát hiện bản mới: v${info.version}`;
    document.getElementById('update-notes-text').innerText = info.releaseNotes;
    
    // Reset UI
    document.getElementById('update-progress-container').style.display = 'none';
    document.getElementById('update-footer').style.display = 'flex';
    document.getElementById('update-progress-bar').style.width = '0%';
    
    openModal('update-modal');
});

ipcRenderer.on('update-not-available', (event, msg) => {
    stopScan(); // DỌN DẸP KHI KIỂM TRA XONG (v3.1.0)
    showNotification("HỆ THỐNG MỚI NHẤT", msg);
});

ipcRenderer.on('update-error', (event, err) => {
    stopScan();
    showNotification("LỖI CẬP NHẬT", "Gặp sự cố: " + err);
    closeModal('update-modal');
});

ipcRenderer.on('update-progress', (event, percent) => {
    document.getElementById('update-progress-container').style.display = 'block';
    document.getElementById('update-footer').style.display = 'none';
    if (percent >= 0) {
        document.getElementById('update-progress-bar').style.width = percent + '%';
        document.getElementById('update-status-text').innerText = `Đang tải: ${percent}%`;
    }
});

ipcRenderer.on('update-progress-msg', (event, msg) => {
    document.getElementById('update-progress-container').style.display = 'block';
    document.getElementById('update-footer').style.display = 'none';
    document.getElementById('update-status-text').innerText = msg;
    document.getElementById('update-status-text').style.color = msg.includes('thử lại') ? '#ffcc00' : '#00f2ff';
});


document.getElementById('update-yes-btn').addEventListener('click', () => {
    if (updateUrl) {
        ipcRenderer.send('start-update', { downloadUrl: updateUrl });
    }
});

document.getElementById('update-no-btn').addEventListener('click', () => {
    closeModal('update-modal');
});

// --- LỊCH SỬ MỞ KHÓA v4.1.0 ---
document.getElementById('view-history-btn')?.addEventListener('click', () => {
    ipcRenderer.send('get-unlock-history');
});

ipcRenderer.on('unlock-history-data', (event, history) => {
    const list = document.getElementById('history-list');
    list.innerHTML = "";
    if (!history || history.length === 0) {
        list.innerHTML = "<p>Chưa có dữ liệu mở khóa.</p>";
    } else {
        history.forEach(h => {
            const item = document.createElement('div');
            item.className = 'face-item';
            const date = new Date(h.timestamp);
            const timeStr = date.toLocaleString('vi-VN');
            item.innerHTML = `<span style="color: #00f2ff;">${h.name}</span><span style="font-size: 0.85em; color: #888;">${timeStr}</span>`;
            list.appendChild(item);
        });
    }
    openModal('history-modal');
});

document.getElementById('close-history-btn')?.addEventListener('click', () => {
    closeModal('history-modal');
});

document.getElementById('clear-history-btn')?.addEventListener('click', () => {
    ipcRenderer.send('clear-unlock-history');
    document.getElementById('history-list').innerHTML = "<p>Đã xóa trắng lịch sử.</p>";
});
