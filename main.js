const { app, BrowserWindow, Tray, Menu, ipcMain, screen, globalShortcut, Notification, powerSaveBlocker, powerMonitor, session } = require('electron');

// Bật GPU compositing phần cứng để UI & Video mượt 60 FPS (tránh đơ lag do CPU Software Rasterizer)
// app.commandLine.appendSwitch('disable-gpu');
// app.commandLine.appendSwitch('disable-software-rasterizer');
// app.commandLine.appendSwitch('disable-gpu-compositing');
app.commandLine.appendSwitch('no-sandbox');
app.commandLine.appendSwitch('disable-gpu-shader-disk-cache'); // Tránh lỗi Access Denied khi tạo cache (v4.5.1)

const path = require('path');
const fs = require('fs');
const os = require('os');
const https = require('https');
const http = require('http');
const { spawn } = require('child_process');
const readline = require('readline');
const { PythonShell } = require('python-shell');
const crypto = require('crypto');
const packageJson = require('./package.json');

let mainWindow;
let tray = null;
let isLocked = true;
let pythonExit = false;
let keyGuardProcess = null;
let psBlockerId = null; // Quản lý ID Tiết kiệm năng lượng (v4.2.0)
let isAiReady = false; // Trạng thái AI Engine đã nạp xong chưa (v6.3.1)
let isScanning = false; // Cờ đang quét tích cực để không bị READY hạ nhầm priority
let aiHibernateTimer = null; // Bộ đếm tắt AI khi chạy nền (Plan 1A)
let isRecoveringRuntime = false; // Cờ chống vòng lặp tự khôi phục Portable khi mất thư mục Temp
let currentSidecarPriority = null; // Cache mức ưu tiên hiện tại

// --- TRÌNH XỬ LÝ LỖI TOÀN CỤC (v4.2.6) ---
process.on('uncaughtException', (err) => {
    logToFile(`CRITICAL ERROR (Uncaught): ${err.message}\nStack: ${err.stack}`);
});
process.on('unhandledRejection', (reason) => {
    logToFile(`CRITICAL ERROR (Unhandled): ${reason}`);
});

// Helper: Điều phối mức ưu tiên xử lý (Native OS API - Không tốn CPU/Subprocess)
function setSidecarPriority(level) {
    if (process.platform !== 'win32') return;

    // BẢO VỆ KHỞI ĐỘNG: Nếu AI chưa nạp xong (chưa READY), TUYỆT ĐỐI không hạ xuống idle
    // để tránh bị Windows Scheduler bỏ đói CPU lúc vừa bật máy!
    if (level === 'idle' && !isAiReady) {
        level = 'normal';
    }

    const priorityMap = {
        'idle': os.constants.priority.PRIORITY_IDLE,
        'normal': os.constants.priority.PRIORITY_NORMAL,
        'high': os.constants.priority.PRIORITY_HIGH
    };
    const targetPri = priorityMap[level] ?? os.constants.priority.PRIORITY_NORMAL;
    
    // Tránh gọi lại nếu priority không thay đổi
    if (currentSidecarPriority === level) return;
    currentSidecarPriority = level;
    
    // Áp dụng cho Python (C++ Win32 API trực tiếp thông qua Node os.setPriority, 0ms, 0 CPU spike)
    const aiPid = (app.isPackaged && pyProcess) ? pyProcess.pid : (pyshell && pyshell.childProcess ? pyshell.childProcess.pid : null);
    if (aiPid) {
        try { os.setPriority(aiPid, targetPri); } catch (e) {}
    }
    
    // Áp dụng cho KeyGuard
    if (keyGuardProcess && keyGuardProcess.pid) {
        try { os.setPriority(keyGuardProcess.pid, targetPri); } catch (e) {}
    }
    
    logToFile(`System Optimization: Set Sidecars Priority to ${level}`);
}

// Vô hiệu hóa/Khôi phục Task Manager khi khóa/mở khóa (Dùng reg.exe native <1ms thay vì powershell.exe)
function setTaskManagerPolicy(disable) {
    if (process.platform !== 'win32') return;
    try {
        if (disable) {
            spawn('reg.exe', [
                'add', 'HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Policies\\System',
                '/v', 'DisableTaskMgr', '/t', 'REG_DWORD', '/d', '1', '/f'
            ], { windowsHide: true });
        } else {
            spawn('reg.exe', [
                'delete', 'HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Policies\\System',
                '/v', 'DisableTaskMgr', '/f'
            ], { windowsHide: true });
        }
        logToFile(`TaskManager Policy: ${disable ? 'DISABLED' : 'ENABLED'}`);
    } catch (e) {
        logToFile(`TaskManager Policy Error: ${e.message}`);
    }
}

// --- SILENT KEYGUARD PLUS (C# Sidecar Source) v3.2.0 (Zero-Disk-IO Optimized) ---
const KEYGUARD_SOURCE = `
using System;
using System.Runtime.InteropServices;
using System.Windows.Forms;
using System.Diagnostics;
using System.Threading;
using System.IO;

class KeyGuard {
    private const int WH_KEYBOARD_LL = 13;
    private const int WM_KEYDOWN = 0x0100;
    private const int WM_SYSKEYDOWN = 0x0104;
    private const int VK_LWIN = 0x5B;
    private const int VK_RWIN = 0x5C;
    private const int VK_TAB = 0x09;
    private const int VK_ESCAPE = 0x1B;
    private const int LLKHF_ALTDOWN = 0x20;

    [DllImport("user32.dll")]
    static extern short GetAsyncKeyState(int vKey);

    private static LowLevelKeyboardProc _proc = HookCallback;
    private static IntPtr _hookID = IntPtr.Zero;
    private static volatile bool _isLocked = true;

    public static void Main(string[] args) {
        bool createdNew;
        using (Mutex mutex = new Mutex(true, "FaceID_Watchdog_Mutex", out createdNew)) {
            if (!createdNew) return;

            string userDataPath = "";
            string exePath = "";
            int pid = 0;

            if (args.Length >= 3) {
                int.TryParse(args[0], out pid);
                exePath = args[1];
                userDataPath = args[2];
            } else if (args.Length >= 4) {
                userDataPath = args[3];
            }

            if (!string.IsNullOrEmpty(userDataPath)) {
                try {
                    string lockFlag = Path.Combine(userDataPath, "FaceID_Lock_Active.flag");
                    _isLocked = File.Exists(lockFlag);

                    if (Directory.Exists(userDataPath)) {
                        FileSystemWatcher watcher = new FileSystemWatcher(userDataPath, "FaceID_Lock_Active.flag");
                        watcher.NotifyFilter = NotifyFilters.FileName | NotifyFilters.LastWrite;
                        watcher.Created += (s, e) => { _isLocked = true; };
                        watcher.Deleted += (s, e) => { _isLocked = false; };
                        watcher.Changed += (s, e) => { _isLocked = File.Exists(lockFlag); };
                        watcher.EnableRaisingEvents = true;
                    }
                } catch {}
            }

            if (pid > 0) {
                Thread watchdog = new Thread(() => {
                    try {
                        Process parent = Process.GetProcessById(pid);
                        parent.WaitForExit(); // Kernel-level blocking: 0% CPU, no 200ms polling loop
                    } catch {}

                    // Hồi sinh App nếu thoát ngoài dự kiến (không có cờ thoát an toàn)
                    if (!string.IsNullOrEmpty(userDataPath)) {
                        string finalFlag = Path.Combine(userDataPath, "FaceID_Safe_Exit.flag");
                        if (!File.Exists(finalFlag) && exePath != "development" && File.Exists(exePath)) {
                            Thread.Sleep(500);
                            try {
                                ProcessStartInfo psi = new ProcessStartInfo { FileName = exePath, UseShellExecute = true };
                                Process.Start(psi);
                            } catch {}
                        }
                    }
                    Environment.Exit(0);
                });
                watchdog.IsBackground = true;
                watchdog.Start();
            }

            _hookID = SetHook(_proc);
            Application.Run();
            UnhookWindowsHookEx(_hookID);
        }
    }

    private delegate IntPtr LowLevelKeyboardProc(int nCode, IntPtr wParam, IntPtr lParam);

    private static IntPtr SetHook(LowLevelKeyboardProc proc) {
        using (Process curProcess = Process.GetCurrentProcess())
        using (ProcessModule curModule = curProcess.MainModule) {
            return SetWindowsHookEx(WH_KEYBOARD_LL, proc, GetModuleHandle(curModule.ModuleName), 0);
        }
    }

    private static IntPtr HookCallback(int nCode, IntPtr wParam, IntPtr lParam) {
        if (nCode >= 0 && (wParam == (IntPtr)WM_KEYDOWN || wParam == (IntPtr)WM_SYSKEYDOWN)) {
            // TỐI ƯU CỰC ĐỘ: Không đọc đĩa File.Exists đồng bộ trong HookCallback (0ms, không drop FPS)
            if (!_isLocked) return CallNextHookEx(_hookID, nCode, wParam, lParam);

            KBDLLHOOKSTRUCT hs = (KBDLLHOOKSTRUCT)Marshal.PtrToStructure(lParam, typeof(KBDLLHOOKSTRUCT));
            
            // Chặn phím Windows
            if (hs.vkCode == VK_LWIN || hs.vkCode == VK_RWIN) return (IntPtr)1;

            // Chặn Alt + Tab
            if (hs.vkCode == VK_TAB && (hs.flags & LLKHF_ALTDOWN) != 0) return (IntPtr)1;

            // Chặn Ctrl + Shift + Esc (Task Manager)
            if (hs.vkCode == VK_ESCAPE) {
                bool ctrl = (GetAsyncKeyState(0x11) & 0x8000) != 0 || (GetAsyncKeyState(0xA2) & 0x8000) != 0 || (GetAsyncKeyState(0xA3) & 0x8000) != 0;
                bool shift = (GetAsyncKeyState(0x10) & 0x8000) != 0 || (GetAsyncKeyState(0xA0) & 0x8000) != 0 || (GetAsyncKeyState(0xA1) & 0x8000) != 0;
                if (ctrl && shift) return (IntPtr)1;
            }
        }
        return CallNextHookEx(_hookID, nCode, wParam, lParam);
    }

    [StructLayout(LayoutKind.Sequential)]
    private struct KBDLLHOOKSTRUCT {
        public int vkCode;
        public int scanCode;
        public int flags;
        public int time;
        public IntPtr dwExtraInfo;
    }

    [DllImport("user32.dll", CharSet = CharSet.Auto, SetLastError = true)]
    private static extern IntPtr SetWindowsHookEx(int idHook, LowLevelKeyboardProc lpfn, IntPtr hMod, uint dwThreadId);

    [DllImport("user32.dll", CharSet = CharSet.Auto, SetLastError = true)]
    [return: MarshalAs(UnmanagedType.Bool)]
    private static extern bool UnhookWindowsHookEx(IntPtr hhk);

    [DllImport("user32.dll", CharSet = CharSet.Auto, SetLastError = true)]
    private static extern IntPtr CallNextHookEx(IntPtr hhk, int nCode, IntPtr wParam, IntPtr lParam);

    [DllImport("kernel32.dll", CharSet = CharSet.Auto, SetLastError = true)]
    private static extern IntPtr GetModuleHandle(string lpModuleName);
}
`;

function compileKeyGuard() {
    if (process.platform !== 'win32') return;
    const tempPath = app.getPath('userData');
    const sourcePath = path.join(tempPath, 'KeyGuard.cs');
    // Đổi tên ngụy trang phiên bản v2 tối ưu hóa (v4.5.0)
    const exePath = path.join(tempPath, 'WinSecurityHealthGuard_v2.exe'); 

    // TỐI ƯU KHỞI ĐỘNG: Bỏ qua biên dịch nếu file thực thi đã tồn tại
    if (fs.existsSync(exePath)) {
        logToFile("KeyGuard binary already exists. Skipping compilation.");
        return;
    }

    fs.writeFileSync(sourcePath, KEYGUARD_SOURCE);
    
    const cscPath = 'C:\\\\Windows\\\\Microsoft.NET\\\\Framework64\\\\v4.0.30319\\\\csc.exe';
    if (fs.existsSync(cscPath)) {
        const compile = spawn(cscPath, ['/target:winexe', `/out:${exePath}`, sourcePath], { shell: true });
        compile.on('close', (code) => {
            if (code === 0) logToFile("KeyGuard Compiled Successfully.");
            else logToFile("KeyGuard Compilation Failed with code: " + code);
        });
    } else {
        logToFile("CSC.EXE NOT FOUND. KeyGuard will not be available.");
    }
}

function compileUpdater() {
    if (process.platform !== 'win32') return;
    const userDataPath = app.getPath('userData');
    const exePath = path.join(userDataPath, 'FaceID_Updater_v2.exe'); 
    
    const formSourceCheck = path.join(__dirname, 'UpdateForm.cs');
    let needsRecompile = !fs.existsSync(exePath);
    if (!needsRecompile && fs.existsSync(formSourceCheck)) {
        try {
            needsRecompile = fs.statSync(formSourceCheck).mtimeMs > fs.statSync(exePath).mtimeMs;
        } catch (e) {}
    }
    if (!needsRecompile) {
        logToFile("FaceID Updater binary already up-to-date. Skipping compilation.");
        return;
    }

    // Đường dẫn CSC.EXE tiêu chuẩn trên Windows
    const cscPath = 'C:\\Windows\\Microsoft.NET\\Framework64\\v4.0.30319\\csc.exe';
    
    if (fs.existsSync(cscPath)) {
        try {
            // Bước 1: Trích xuất nội dung file .cs ra thư mục tạm (csc.exe không đọc được file trong ASAR)
            const checkerSourcePath = path.join(__dirname, 'UpdateChecker.cs');
            const formSourcePath = path.join(__dirname, 'UpdateForm.cs');
            
            const checkerTempPath = path.join(userDataPath, 'UpdateChecker.cs');
            const formTempPath = path.join(userDataPath, 'UpdateForm.cs');

            if (fs.existsSync(checkerSourcePath)) {
                fs.writeFileSync(checkerTempPath, fs.readFileSync(checkerSourcePath));
            }
            if (fs.existsSync(formSourcePath)) {
                fs.writeFileSync(formTempPath, fs.readFileSync(formSourcePath));
            }

            if (fs.existsSync(checkerTempPath) && fs.existsSync(formTempPath)) {
                logToFile("Compiling C# Updater Sidecar (WebClient Mode)...");
                const compile = spawn(cscPath, [
                    '/target:winexe', 
                    `/out:"${exePath}"`, 
                    '/reference:System.Windows.Forms.dll',
                    '/reference:System.Drawing.dll',
                    '/reference:System.Xml.dll',
                    '/reference:System.Xml.Linq.dll',
                    `"${checkerTempPath}"`, 
                    `"${formTempPath}"`
                ], { shell: true });
                
                let compileLogs = "";
                compile.stdout.on('data', (data) => { compileLogs += data.toString(); });
                compile.stderr.on('data', (data) => { compileLogs += data.toString(); });

                compile.on('close', (code) => {
                    if (code === 0) {
                        logToFile("FaceID Updater Compiled Successfully.");
                        try { fs.unlinkSync(checkerTempPath); fs.unlinkSync(formTempPath); } catch(e) {}
                    } else {
                        logToFile("FaceID Updater Compilation FAILED! Output:\n" + compileLogs);
                    }
                });
            } else {
                logToFile("C# Source files not found for compilation.");
            }
        } catch (e) {
            logToFile("Error during C# compilation process: " + e.message);
        }
    } else {
        logToFile("CSC.EXE NOT FOUND at " + cscPath);
    }
}

function manageKeyGuard(enable) {
    if (process.platform !== 'win32') return;
    const exePath = path.join(app.getPath('userData'), 'WinSecurityHealthGuard_v2.exe');
    const flagPath = path.join(app.getPath('userData'), 'FaceID_Safe_Exit.flag');

    if (enable) {
        try { if (fs.existsSync(flagPath)) fs.unlinkSync(flagPath); } catch(e) {}
        if (fs.existsSync(exePath) && (!keyGuardProcess || keyGuardProcess.killed)) {
            // Lấy đường dẫn EXE chuẩn: Ưu tiên bản Portable, sau đó đến bản thực thi hiện tại (v4.3.2)
            const thisExe = process.env.PORTABLE_EXECUTABLE_FILE || app.getPath('exe') || 'development';
            
            keyGuardProcess = spawn(exePath, [process.pid.toString(), app.isPackaged ? thisExe : 'development', app.getPath('userData')], {
                windowsHide: true,
                detached: true 
            });
            if (keyGuardProcess.unref) keyGuardProcess.unref();
            
            // --- CƠ CHẾ BẢO VỆ CHÉO (v4.3.0) ---
            // Nếu Watchdog bị tắt đột ngột, Electron sẽ ngay lập tức hồi sinh nó.
            keyGuardProcess.on('exit', (code) => {
                const safeExit = fs.existsSync(flagPath);
                if (!safeExit) {
                    logToFile("KeyGuard KILLED unexpectedly! Respawning in 1s...");
                    keyGuardProcess = null;
                    setTimeout(() => manageKeyGuard(true), 1000);
                }
            });

            logToFile("KeyGuard Activated (Immortal Mode).");
        }
    } else {
        try { fs.writeFileSync(flagPath, 'SAFE_EXIT'); } catch(e) {}
        if (keyGuardProcess) {
            keyGuardProcess.kill();
            keyGuardProcess = null;
            logToFile("KeyGuard Deactivated.");
        }
    }
}

function hashPassword(password) {
    if (!password) return '';
    return crypto.createHash('sha256').update(password).digest('hex');
}

function verifyPassword(input, storedHash) {
    if (!storedHash) return false;
    
    // Migration logic (v3.1.0): Support both plain-text (old) and hashed (new)
    if (storedHash.length !== 64) {
        // Old password detected
        if (input === storedHash) {
            // Auto-migrate to hash
            config.adminPass = hashPassword(config.adminPass);
            config.secretPass = hashPassword(config.secretPass);
            saveConfig();
            return true;
        }
        return false;
    }
    return hashPassword(input) === storedHash;
}

// Config Management (Passwords)
const configPath = path.join(app.getPath('userData'), 'config.json');
let config = {
    adminPass: '8d969eef6ecad3c29a3a629280e686cf0c3f5d5a86aff3ca12020c923adc6c92',
    secretPass: '983637e6f854ca68c8b677a83d7249b0eb23e3e0ff4864115e5899982759e51c',
    autoLockTimer: 0,
    ecoMode: true,
    cameraDeviceId: ''
};

function loadConfig() {
    if (fs.existsSync(configPath)) {
        try {
            const data = fs.readFileSync(configPath, 'utf8');
            const loaded = JSON.parse(data);
            config = { ...config, ...loaded };
            
            // Đảm bảo luôn có pass mặc định nếu bị xóa/hỏng (v3.1.3)
            if (!config.adminPass) config.adminPass = '8d969eef6ecad3c29a3a629280e686cf0c3f5d5a86aff3ca12020c923adc6c92';
            if (!config.secretPass) config.secretPass = '983637e6f854ca68c8b677a83d7249b0eb23e3e0ff4864115e5899982759e51c';
            if (config.ecoMode === undefined) config.ecoMode = true;
        } catch (e) {
            console.error("Failed to load config:", e);
        }
    } else {
        saveConfig();
    }
}

function saveConfig() {
    try {
        fs.writeFileSync(configPath, JSON.stringify(config, null, 2));
    } catch (e) {
        console.error("Failed to save config:", e);
    }
}

loadConfig();

// Single Instance Lock
const gotTheLock = app.requestSingleInstanceLock();

if (!gotTheLock) {
    app.quit();
} else {
    app.on('second-instance', (event, commandLine, workingDirectory) => {
        if (mainWindow) {
            if (mainWindow.isMinimized()) mainWindow.restore();
            // Chỉ gọi lockApp nếu đang không ở trạng thái Khóa (v4.3.3 - Fix lỗi nháy máy)
            if (!isLocked) {
                lockApp(); 
            }
            mainWindow.focus();
        }
    });
}

// --- HYBRID AI ENGINE INITIALIZATION ---
let pyshell = null; // Standard Mode
let pyProcess = null; // EXE Packaged Mode

function getAiEnv() {
    return {
        ...process.env,
        PYTHONUNBUFFERED: "1",
        OPENBLAS_NUM_THREADS: "1",
        OMP_NUM_THREADS: "1",
        MKL_NUM_THREADS: "1",
        NUMEXPR_NUM_THREADS: "1"
    };
}

function sendToAi(payload) {
    try {
        if (app.isPackaged && pyProcess && !pyProcess.killed && pyProcess.stdin && pyProcess.stdin.writable) {
            pyProcess.stdin.write(JSON.stringify(payload) + '\n');
            return true;
        }
        if (pyshell && pyshell.childProcess && !pyshell.childProcess.killed) {
            pyshell.send(payload);
            return true;
        }
    } catch (e) {
        logToFile('AI STDIN WRITE ERR: ' + e.message);
    }
    return false;
}

function shutdownPython() {
    pythonExit = true;
    isAiReady = false;
    currentSidecarPriority = null;

    if (pyProcess) {
        const proc = pyProcess;
        pyProcess = null;
        try {
            if (!proc.killed && proc.stdin && proc.stdin.writable) {
                proc.stdin.write(JSON.stringify({ mode: 'shutdown' }) + '\n');
            }
        } catch (e) {}
        setTimeout(() => {
            try { if (!proc.killed) proc.kill(); } catch (e) {}
        }, 500);
    }

    if (pyshell) {
        const ps = pyshell;
        pyshell = null;
        try { ps.send({ mode: 'shutdown' }); } catch (e) {}
        setTimeout(() => {
            try {
                if (ps.childProcess && !ps.childProcess.killed) ps.childProcess.kill();
                else ps.kill();
            } catch (e) {}
        }, 500);
    }

    if (mainWindow && !mainWindow.isDestroyed()) {
        mainWindow.webContents.send('python-status', { ready: false });
    }
    logToFile("AI Engine hibernated (0 MB RAM in background).");
}

function initPython() {
    try {
        if ((app.isPackaged && pyProcess && !pyProcess.killed) ||
            (!app.isPackaged && pyshell && pyshell.childProcess && !pyshell.childProcess.killed)) {
            return;
        }
        pythonExit = false;

        if (app.isPackaged) {
            // PROD - Run from bundled Executable
            const exePath = path.join(process.resourcesPath, 'python_core', 'WinBiometricRuntime', 'WinBiometricRuntime.exe');
            logToFile("Attempting to start AI EXE at: " + exePath);
            
            if (fs.existsSync(exePath)) {
                logToFile("AI EXE Found. Spawning process...");
                const proc = spawn(exePath, [], {
                    stdio: ['pipe', 'pipe', 'pipe'],
                    windowsHide: true,
                    env: getAiEnv()
                });
                pyProcess = proc;

                const rl = readline.createInterface({
                    input: proc.stdout,
                    terminal: false
                });

                rl.on('line', (line) => {
                    if (pyProcess !== proc) return;
                    if (line.trim()) {
                        try {
                            const result = JSON.parse(line);
                            if (result.status === "READY") {
                                isAiReady = true;
                                logToFile("AI ENGINE SIGNALED READY.");
                                if (isScanning) {
                                    setSidecarPriority('high');
                                } else if (isLocked) {
                                    setSidecarPriority('idle');
                                }
                                if (mainWindow && !mainWindow.isDestroyed()) {
                                    mainWindow.webContents.send('python-status', { ready: true });
                                }
                            }
                            if (mainWindow && !mainWindow.isDestroyed()) {
                                mainWindow.webContents.send('python-result', result);
                            }
                        } catch (e) {
                            logToFile('AI JSON PARSE ERR: ' + line);
                        }
                    }
                });

                proc.on('error', (err) => {
                    if (pyProcess !== proc) return;
                    logToFile('AI SPAWN ERROR: ' + err.message);
                });

                proc.on('exit', (code) => {
                    if (pyProcess !== proc) return;
                    pyProcess = null;
                    isAiReady = false;
                    currentSidecarPriority = null;
                    if (mainWindow && !mainWindow.isDestroyed()) {
                        mainWindow.webContents.send('python-status', { ready: false });
                    }
                    if (isLocked && !pythonExit) {
                        logToFile(`AI ENGINE KILLED (Code: ${code})! Restarting AI...`);
                        setTimeout(initPython, 1000); // Tự động hồi sinh AI (v4.3.1)
                    }
                });

                proc.stderr.on('data', (data) => {
                    if (pyProcess !== proc) return;
                    logToFile('AI STDERR: ' + data.toString());
                });

                return;
            } else {
                logToFile("CRITICAL: AI EXE NOT FOUND at " + exePath);
                const portableExe = process.env.PORTABLE_EXECUTABLE_FILE;
                if (portableExe && fs.existsSync(portableExe) && !isRecoveringRuntime) {
                    isRecoveringRuntime = true;
                    logToFile("Attempting Portable self-recovery from: " + portableExe);
                    if (mainWindow && !mainWindow.isDestroyed()) {
                        mainWindow.webContents.send('python-result', {
                            success: false,
                            status: 'runtime_recovering',
                            detail: 'Phát hiện file AI tạm bị dọn — Đang tự khôi phục...'
                        });
                    }
                    try {
                        fs.writeFileSync(path.join(app.getPath('userData'), 'FaceID_Status.tmp'), 'LOCKED');
                        fs.writeFileSync(path.join(app.getPath('userData'), 'FaceID_Safe_Exit.flag'), 'SAFE_EXIT');
                    } catch (e) {}
                    try {
                        spawn(portableExe, [], {
                            detached: true,
                            stdio: 'ignore',
                            windowsHide: false
                        }).unref();
                    } catch (e) {
                        logToFile("Portable self-recovery spawn error: " + e.message);
                    }
                    setTimeout(() => {
                        manageKeyGuard(false);
                        globalShortcut.unregisterAll();
                        app.exit(0);
                    }, 400);
                } else if (!isRecoveringRuntime && mainWindow && !mainWindow.isDestroyed()) {
                    mainWindow.webContents.send('python-result', {
                        success: false,
                        status: 'ai_missing',
                        detail: 'Không tìm thấy AI Runtime (thư mục Temp đã bị xóa). Vui lòng mở lại ứng dụng.'
                    });
                }
                return;
            }
        }
        
        // DEV - Run from .venv source
        const pyOptions = {
            mode: 'json',
            pythonPath: path.join(__dirname, '.venv', 'Scripts', 'python.exe'), 
            pythonOptions: ['-u'], 
            scriptPath: __dirname,
            env: getAiEnv()
        };
        const ps = new PythonShell('face_logic.py', pyOptions);
        pyshell = ps;
        
        ps.on('message', (message) => {
            if (pyshell !== ps) return;
            console.log('[AI OUTPUT]:', message); // LOG TO TERMINAL v2.1.3
            if (message && message.status === "READY") {
                isAiReady = true;
                logToFile("AI ENGINE SIGNALED READY (DEV).");
                if (isScanning) {
                    setSidecarPriority('high');
                } else if (isLocked) {
                    setSidecarPriority('idle');
                }
                if (mainWindow && !mainWindow.isDestroyed()) {
                    mainWindow.webContents.send('python-status', { ready: true });
                }
            }
            if (mainWindow && !mainWindow.isDestroyed()) {
                mainWindow.webContents.send('python-result', message);
            }
        });
        ps.on('stderr', (stderr) => {
            if (pyshell !== ps) return;
            console.log('AI DEV DEBUG:', stderr);
        });
        ps.on('error', (err) => {
            if (pyshell !== ps) return;
            console.error('AI DEV ERROR:', err);
        });
        ps.on('close', () => {
            if (pyshell !== ps) return;
            pyshell = null;
            isAiReady = false;
            currentSidecarPriority = null;
            if (mainWindow && !mainWindow.isDestroyed()) {
                mainWindow.webContents.send('python-status', { ready: false });
            }
            if (isLocked && !pythonExit) {
                logToFile('AI DEV PROCESS EXITED! Restarting AI...');
                setTimeout(initPython, 1000);
            }
        });
        
    } catch (e) {
        logToFile("Failed to init AI Engine: " + e.message);
    }
}

// Hệ thống ghi log ra tệp có xoay vòng tối đa 2MB (v2.8.7 + v6.4)
function logToFile(msg) {
    try {
        const logPath = path.join(app.getPath('userData'), 'debug_log.txt');
        const oldLogPath = path.join(app.getPath('userData'), 'debug_log.old.txt');
        if (fs.existsSync(logPath)) {
            const stat = fs.statSync(logPath);
            if (stat.size > 2 * 1024 * 1024) {
                try { if (fs.existsSync(oldLogPath)) fs.unlinkSync(oldLogPath); } catch (e) {}
                fs.renameSync(logPath, oldLogPath);
            }
        }
        const timestamp = new Date().toISOString();
        fs.appendFileSync(logPath, `[${timestamp}] ${msg}\n`);
    } catch (e) {}
}

let shieldWindows = [];

function createShields() {
    const displays = screen.getAllDisplays();
    const primaryId = screen.getPrimaryDisplay().id;
    
    displays.forEach(display => {
        if (display.id !== primaryId) {
            const shield = new BrowserWindow({
                x: display.bounds.x,
                y: display.bounds.y,
                width: display.bounds.width,
                height: display.bounds.height,
                fullscreen: true,
                alwaysOnTop: true,
                kiosk: true,
                frame: false,
                skipTaskbar: true,
                resizable: false,
                backgroundColor: '#000000',
                webPreferences: { nodeIntegration: false, contextIsolation: true }
            });
            shield.on('close', (e) => {
                if (isLocked) e.preventDefault();
            });
            shieldWindows.push(shield);
        }
    });
}

function destroyShields() {
    shieldWindows.forEach(w => {
        if (!w.isDestroyed()) w.destroy();
    });
    shieldWindows = [];
}

function createWindow() {
    const { width, height } = screen.getPrimaryDisplay().workAreaSize;

    // Tắt Menu mặc định của ứng dụng (Triệt tiêu "Bảng Electron") (v4.2.2)
    Menu.setApplicationMenu(null);

    mainWindow = new BrowserWindow({
        width: width,
        height: height,
        show: true, // Hiển thị ngay (v4.2.6 - Fix lỗi đen màn hình)
        fullscreen: true,
        alwaysOnTop: true,
        kiosk: true,
        frame: false,
        skipTaskbar: true,
        resizable: false,
        webPreferences: {
            nodeIntegration: true,
            contextIsolation: false,
            backgroundThrottling: true
        },
        icon: path.join(__dirname, 'assets/icon.png')
    });

    mainWindow.loadFile('index.html');

    // Chặn phím hệ thống nếu có thể (v4.2.6)
    mainWindow.on('close', (e) => {
        if (isLocked) e.preventDefault();
    });

    mainWindow.on('blur', () => {
        if (isLocked) {
            mainWindow.setAlwaysOnTop(true, 'screen-saver');
            mainWindow.setKiosk(true); // Ép lại kiosk
            mainWindow.focus();
        }
    });
}

function createTray() {
    try {
        const iconPath = path.join(__dirname, 'assets/icon.png');
        tray = new Tray(iconPath);
        
        const contextMenu = Menu.buildFromTemplate([
            { label: 'FaceID Security (v' + packageJson.version + ')', enabled: false },
            { type: 'separator' },
            { label: 'Kiểm tra bản cập nhật mới', click: () => { checkAndDownloadUpdate(); } },
            { type: 'separator' },
            { label: 'Thoát hoàn toàn app', click: () => { 
                mainWindow.show();
                mainWindow.focus();
                mainWindow.webContents.send('request-exit-pass'); 
            } }
        ]);

        tray.setToolTip('FaceID App - Đang chạy ngầm');
        tray.setContextMenu(contextMenu);
        tray.on('click', () => { lockApp(); });
    } catch (e) {
        console.error("Tray creation failed:", e);
    }
}

function lockApp() {
    isLocked = true;
    isScanning = false;
    if (aiHibernateTimer) {
        clearTimeout(aiHibernateTimer);
        aiHibernateTimer = null;
    }
    try { createShields(); } catch (e) {}
    
    // Ghi nhớ trạng thái khóa cho Watchdog và Hồi sinh (v4.4.0)
    try {
        fs.writeFileSync(path.join(app.getPath('userData'), 'FaceID_Lock_Active.flag'), 'LOCKED');
        fs.writeFileSync(path.join(app.getPath('userData'), 'FaceID_Status.tmp'), 'LOCKED');
    } catch(e) {}

    mainWindow.show();
    mainWindow.setFullScreen(true);
    mainWindow.setKiosk(true);
    mainWindow.setAlwaysOnTop(true, 'screen-saver');

    // Đánh thức AI Engine nếu đang ngủ đông ở nền
    initPython();

    // Khóa phím qua Python (Windows key, etc)
    sendToAi({ mode: 'lock_keys' });

    // Chặn các phím thoát hiểm qua Sidecar (v3.1.5)
    manageKeyGuard(true);

    // Vô hiệu hóa Task Manager khi khóa (v6.1.0)
    setTaskManagerPolicy(true);

    try { globalShortcut.register('Alt+Tab', () => { return false; }); } catch (e) {}
    try { globalShortcut.register('CommandOrControl+Esc', () => { return false; }); } catch (e) {}
    try { globalShortcut.register('Alt+F4', () => { return false; }); } catch (e) {}
    try { globalShortcut.register('CommandOrControl+W', () => { return false; }); } catch (e) {}

    // Ngăn máy ngủ/tắt màn hình khi khóa CHỈ khi Eco Mode tắt (Eco Mode bật sẽ cho phép Windows tắt màn hình)
    if (!config.ecoMode) {
        if (psBlockerId === null) {
            psBlockerId = powerSaveBlocker.start('prevent-display-sleep');
            logToFile(`PowerSaveBlocker started (Always Wake): prevent-display-sleep`);
        }
    }

    // Tối ưu ưu tiên (v6.3.1): Chỉ hạ về 'idle' NẾU AI đã nạp xong (READY).
    // Nếu đang boot, giữ ở 'normal' để Windows cấp đủ CPU cho AI nạp nhanh nhất!
    setSidecarPriority(isAiReady ? 'idle' : 'normal');

    if (mainWindow && !mainWindow.isDestroyed()) {
        mainWindow.webContents.send('python-status', { ready: isAiReady });
        mainWindow.webContents.send('app-locked');
    }
}

function unlockApp() {
    isLocked = false;
    isScanning = false;
    try { destroyShields(); } catch (e) {}
    
    // Ghi nhớ trạng thái mở cho Watchdog và Hồi sinh (v4.4.0)
    try {
        const lockFlag = path.join(app.getPath('userData'), 'FaceID_Lock_Active.flag');
        if (fs.existsSync(lockFlag)) fs.unlinkSync(lockFlag);
        fs.writeFileSync(path.join(app.getPath('userData'), 'FaceID_Status.tmp'), 'UNLOCKED');
    } catch(e) {}

    mainWindow.setKiosk(false);
    mainWindow.setAlwaysOnTop(false);
    mainWindow.setFullScreen(false);
    mainWindow.hide();

    // Mở khóa phím qua Python
    sendToAi({ mode: 'unlock_keys' });
    
    try { globalShortcut.unregister('Alt+Tab'); } catch (e) {}
    try { globalShortcut.unregister('CommandOrControl+Esc'); } catch (e) {}
    try { globalShortcut.unregister('Alt+F4'); } catch (e) {}
    try { globalShortcut.unregister('CommandOrControl+W'); } catch (e) {}

    // Khôi phục Task Manager khi mở khóa (v6.1.0)
    setTaskManagerPolicy(false);

    // Giải phóng năng lượng: Cho phép máy ngủ khi đã mở khóa (v4.2.0)
    if (psBlockerId !== null) {
        powerSaveBlocker.stop(psBlockerId);
        psBlockerId = null;
    }

    // Hạ mức ưu tiên: Cho AI ngủ đông để nhường máy cho việc khác (v4.2.0)
    setSidecarPriority('idle');

    // Plan 1A: Sau 15 giây ở trạng thái mở khóa chạy nền, tắt hẳn AI Engine để giải phóng ~230MB WS / ~800MB+ Private RAM
    if (aiHibernateTimer) clearTimeout(aiHibernateTimer);
    aiHibernateTimer = setTimeout(() => {
        aiHibernateTimer = null;
        if (!isLocked && !isScanning) {
            shutdownPython();
            if (mainWindow && !mainWindow.isDestroyed()) {
                mainWindow.webContents.session.clearCache().catch(() => {});
            }
        }
    }, 15000);

    if (mainWindow && !mainWindow.isDestroyed()) {
        mainWindow.webContents.send('app-unlocked');
    }
}

app.whenReady().then(() => {
    // Cấp quyền Camera/Media trên defaultSession trước khi tạo BrowserWindow
    session.defaultSession.setPermissionCheckHandler((webContents, permission) => {
        if (permission === 'media' || permission === 'camera' || permission === 'videoCapture') return true;
        return false;
    });
    session.defaultSession.setPermissionRequestHandler((webContents, permission, callback) => {
        if (permission === 'media' || permission === 'camera' || permission === 'videoCapture') {
            return callback(true);
        }
        logToFile(`Permission denied: ${permission}`);
        callback(false);
    });

    // --- KHÔI PHỤC & ƯU TIÊN PHÍM TẮT HỆ THỐNG (v4.4.2) ---
    const registerShortcut = (keys, action, name) => {
        try {
            const success = globalShortcut.register(keys, action);
            if (success) logToFile(`Shortcut [${name}] registered: ${keys}`);
            else logToFile(`CRITICAL: Shortcut [${name}] FAILED to register: ${keys}`);
            return success;
        } catch (e) {
            logToFile(`ERROR registering [${name}]: ${e.message}`);
            return false;
        }
    };

    // Đăng ký Ctrl+Alt+K (Khóa)
    registerShortcut('CommandOrControl+Alt+K', () => { lockApp(); }, "LOCK_MASTER");

    // Đăng ký Ctrl+Alt+L (Mở/Thoát)
    registerShortcut('CommandOrControl+Alt+L', () => {
        if (mainWindow) {
            mainWindow.show();
            mainWindow.focus();
            mainWindow.webContents.send('request-exit-pass');
        }
    }, "UNLOCK_MASTER");

    // Dọn dẹp trạng thái lỗi cũ (v4.3.3)
    try {
        const flagPath = path.join(app.getPath('userData'), 'FaceID_Safe_Exit.flag');
        if (fs.existsSync(flagPath)) fs.unlinkSync(flagPath);
    } catch(e) {}
    
    // AutoRun chuẩn hóa (Native reg.exe thay thế PowerShell, tránh đăng ký electron.exe dư thừa khi dev)
    try {
        // Luôn dọn key electron.app.Electron dư thừa nếu từng được tạo từ môi trường dev cũ
        spawn('reg.exe', [
            'delete', 'HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Run',
            '/v', 'electron.app.Electron', '/f'
        ], { windowsHide: true });

        const portablePath = process.env.PORTABLE_EXECUTABLE_FILE;
        if (app.isPackaged && portablePath) {
            app.setLoginItemSettings({ openAtLogin: false });

            // Lưu trực tiếp file EXE vào Registry thông qua reg.exe siêu nhẹ
            spawn('reg.exe', [
                'add', 'HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Run',
                '/v', 'FaceID Security', '/t', 'REG_SZ', '/d', `"${portablePath}" --startup`, '/f'
            ], { windowsHide: true });
        } else if (app.isPackaged) {
            spawn('reg.exe', [
                'delete', 'HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Run',
                '/v', 'FaceID Security', '/f'
            ], { windowsHide: true });

            // Bản cài đặt thường (không phải Portable)
            app.setLoginItemSettings({
                openAtLogin: true,
                path: process.execPath,
                args: ['--startup']
            });
        } else {
            // Môi trường Dev: KHÔNG đăng ký electron.exe vào Windows Startup và KHÔNG xóa key bản cài chính
            app.setLoginItemSettings({ openAtLogin: false });
        }
    } catch(e) {
        logToFile('AutoRun Registration Error: ' + e.message);
    }

    compileKeyGuard();
    compileUpdater();
    createWindow();
    createTray();
    
    // Khởi động module theo dõi Treo máy (v4.1.1)
    setInterval(() => {
        const timerVal = parseInt(config.autoLockTimer, 10) || 0;
        if (!isLocked && timerVal > 0) {
            try {
                const idleTime = powerMonitor.getSystemIdleTime();
                if (idleTime >= timerVal) {
                    logToFile(`Auto-Lock Triggered: Idle for ${idleTime}s (Limit: ${timerVal}s)`);
                    lockApp();
                }
            } catch (e) {
                logToFile("PowerMonitor Error: " + e.message);
            }
        }
    }, 2000); // Kiểm tra mỗi 2 giây cho nhạy

    globalShortcut.register('CommandOrControl+Shift+I', () => {
        if (!app.isPackaged && mainWindow) mainWindow.webContents.toggleDevTools();
    });

    // Kiểm tra trạng thái hồi sinh (v4.4.0)
    let shouldLockOnStartup = true;
    try {
        const isSystemStartup = process.argv.includes('--startup');
        const statusFile = path.join(app.getPath('userData'), 'FaceID_Status.tmp');
        if (fs.existsSync(statusFile)) {
            const status = fs.readFileSync(statusFile, 'utf8');
            // Nếu vừa reboot máy (mất điện/reset) thì file tmp có thể vẫn là UNLOCKED 
            // nhưng app chạy từ Registry thì nên mặc định LOCK.
            // Trừ khi đây là một lần "Hồi sinh" (Watchdog restart) thì mới giữ UNLOCKED.
            if (status === 'UNLOCKED' && !isSystemStartup) shouldLockOnStartup = false;
            fs.unlinkSync(statusFile); // Xóa sau khi dùng để tránh dính cho lần boot sau
        }
    } catch(e) {}

    if (shouldLockOnStartup) {
        lockApp();
    } else {
        // Hồi sinh lặng lẽ ở tray (v4.4.0)
        isLocked = false;
        setTaskManagerPolicy(false); // Khôi phục Task Manager khi hồi sinh unlocked (v6.1.0)
        manageKeyGuard(true); // Bật watchdog để bảo vệ tiến trình
        setSidecarPriority('idle');
        if (mainWindow) mainWindow.hide();
    }

    // --- HARD LOCK LOOP v4.2.2 ---
    // Trong 10 giây đầu khởi chạy, ép cửa sổ khóa liên tục để chống lại việc bị đè lúc Login
    let loopCount = 0;
    const hardLockInterval = setInterval(() => {
        if (isLocked && mainWindow && !mainWindow.isDestroyed()) {
            mainWindow.setKiosk(true);
            mainWindow.setAlwaysOnTop(true, 'screen-saver');
            if (loopCount % 4 === 0) mainWindow.focus(); // Mỗi 2s lấy lại focus một lần
        }
        loopCount++;
        if (loopCount > 20) clearInterval(hardLockInterval); // Sau 10s (20 * 500ms) thì dừng loop
    }, 500); // 500ms cho mượt

    // --- ĐỒNG BỘ POWERMONITOR CHO ECO MODE (v6.2.0) ---
    powerMonitor.on('display-sleep', () => {
        logToFile('PowerMonitor: Display is sleeping');
        if (config.ecoMode && isLocked && mainWindow && !mainWindow.isDestroyed()) {
            logToFile('Eco Mode: Hiding lock window during display sleep to allow system sleep');
            mainWindow.hide();
            mainWindow.setKiosk(false);
            mainWindow.setAlwaysOnTop(false);
        }
    });

    powerMonitor.on('display-wakeup', () => {
        logToFile('PowerMonitor: Display woke up');
        if (isLocked && mainWindow && !mainWindow.isDestroyed()) {
            logToFile('Restoring lock screen window properties');
            mainWindow.show();
            mainWindow.setKiosk(true);
            mainWindow.setAlwaysOnTop(true, 'screen-saver');
            mainWindow.focus();
        }
    });

    // (Phím tắt Master đã được di chuyển lên đầu block whenReady v4.4.2)
});

ipcMain.on('unlock-success', () => { unlockApp(); });
ipcMain.on('request-lock', () => { lockApp(); });

ipcMain.on('get-user-data-path', (event) => {
    event.reply('user-data-path', app.getPath('userData'), config);
});

ipcMain.on('update-config', (event, newConfig) => {
    // Tự động mã hóa mật khẩu nếu có thay đổi (v3.1.0)
    if (newConfig.adminPass) newConfig.adminPass = hashPassword(newConfig.adminPass);
    if (newConfig.secretPass) newConfig.secretPass = hashPassword(newConfig.secretPass);
    
    config = { ...config, ...newConfig };
    saveConfig();
    logToFile(`Config updated: AutoLock=${config.autoLockTimer}s, EcoMode=${config.ecoMode}`);
    
    // Nếu trạng thái khóa đang hoạt động, cập nhật lại PowerSaveBlocker để áp dụng ngay lập tức
    if (isLocked) {
        if (psBlockerId !== null) {
            powerSaveBlocker.stop(psBlockerId);
            psBlockerId = null;
        }
        if (!config.ecoMode) {
            psBlockerId = powerSaveBlocker.start('prevent-display-sleep');
            logToFile(`PowerSaveBlocker updated (Always Wake): prevent-display-sleep`);
        } else {
            logToFile(`PowerSaveBlocker released due to Eco Mode activation`);
        }
    }
    
    event.reply('config-updated', { success: true });
});

// --- IPC ĐIỀU PHỐI ƯU TIÊN AI (v4.5.0 + Plan 1A) ---
ipcMain.on('start-scanning', () => {
    isScanning = true;
    if (aiHibernateTimer) {
        clearTimeout(aiHibernateTimer);
        aiHibernateTimer = null;
    }
    initPython();
    setSidecarPriority('high');
    if (psBlockerId === null) {
        psBlockerId = powerSaveBlocker.start('prevent-display-sleep');
        logToFile(`PowerSaveBlocker started (Scanning Active): prevent-display-sleep`);
    }
});

ipcMain.on('stop-scanning', () => {
    isScanning = false;
    if (isLocked) {
        setSidecarPriority('idle');
        if (config.ecoMode && psBlockerId !== null) {
            powerSaveBlocker.stop(psBlockerId);
            psBlockerId = null;
            logToFile(`PowerSaveBlocker stopped (Scanning Idle & Eco Mode Active)`);
        }
    } else {
        setSidecarPriority('normal');
        if (psBlockerId !== null) {
            powerSaveBlocker.stop(psBlockerId);
            psBlockerId = null;
            logToFile(`PowerSaveBlocker stopped (Unlocked)`);
        }
    }
});

ipcMain.on('reset-scan', () => {
    sendToAi({ mode: 'reset_scan' });
});

ipcMain.on('get-ai-status', (event) => {
    event.reply('python-status', { ready: isAiReady });
});

ipcMain.on('log-renderer-error', (event, msg) => {
    logToFile(`[RENDERER] ${msg}`);
});

ipcMain.on('update-settings', (event, { newAdminPass, newSecretPass }) => {
    if (newAdminPass) config.adminPass = hashPassword(newAdminPass);
    if (newSecretPass) config.secretPass = hashPassword(newSecretPass);
    saveConfig();
    event.reply('update-settings-result', { success: true });
});

ipcMain.on('verify-password', (event, { password, type }) => {
    let isValid = false;
    if (type === 'admin') {
        isValid = verifyPassword(password, config.adminPass) || verifyPassword(password, config.secretPass);
    } else if (type === 'secret') {
        isValid = verifyPassword(password, config.secretPass);
    }
    event.reply('verify-password-result', { isValid, type });
});

ipcMain.on('exit-app-verified', () => {
    setTaskManagerPolicy(false); // Khôi phục Task Manager trước khi thoát (v6.1.0)
    isLocked = false;
    isScanning = false;
    if (aiHibernateTimer) { clearTimeout(aiHibernateTimer); aiHibernateTimer = null; }
    manageKeyGuard(false);
    globalShortcut.unregisterAll();
    shutdownPython();
    app.exit(0);
});

ipcMain.on('cancel-exit-modal', () => {
    if (!isLocked && mainWindow && !mainWindow.isDestroyed()) {
        mainWindow.hide();
    }
});

// --- LỊCH SỬ MỞ KHÓA v4.1.0 ---
ipcMain.on('record-unlock-history', (event, name) => {
    const historyPath = path.join(app.getPath('userData'), 'unlock_history.json');
    let history = [];
    if (fs.existsSync(historyPath)) {
        try { history = JSON.parse(fs.readFileSync(historyPath, 'utf8')); } catch(e) {}
    }
    history.unshift({ name, timestamp: new Date().toISOString() });
    if (history.length > 200) history = history.slice(0, 200);
    try { fs.writeFileSync(historyPath, JSON.stringify(history, null, 2)); } catch(e) {}
});

ipcMain.on('get-unlock-history', (event) => {
    const historyPath = path.join(app.getPath('userData'), 'unlock_history.json');
    let history = [];
    if (fs.existsSync(historyPath)) {
        try { history = JSON.parse(fs.readFileSync(historyPath, 'utf8')); } catch(e) {}
    }
    event.reply('unlock-history-data', history);
});

ipcMain.on('clear-unlock-history', (event) => {
    const historyPath = path.join(app.getPath('userData'), 'unlock_history.json');
    try { if (fs.existsSync(historyPath)) fs.unlinkSync(historyPath); } catch(e) {}
});

ipcMain.on('process-image', (event, data) => {
    data.user_data_path = app.getPath('userData');
    sendToAi(data);
});

ipcMain.on('check-registration-status', (event) => {
    const userDataPath = app.getPath('userData');
    const pythonRegPath = path.join(userDataPath, 'faces_v2.json');
    let hasPythonReg = false;
    if (fs.existsSync(pythonRegPath)) {
        try {
            const data = JSON.parse(fs.readFileSync(pythonRegPath, 'utf8'));
            hasPythonReg = Array.isArray(data) ? data.length > 0 : false;
        } catch(e) {}
    }
    event.reply('registration-status-result', { hasPythonReg });
});
// --- AUTO UPDATE ENGINE ---
function isNewerVersion(latest, current) {
    const l = latest.split('.').map(Number);
    const c = current.split('.').map(Number);
    for (let i = 0; i < 3; i++) {
        if (l[i] > (c[i] || 0)) return true;
        if (l[i] < (c[i] || 0)) return false;
    }
    return false;
}

let popupWindow = null;
function showStyledPopup(title, msg) {
    if (popupWindow) popupWindow.close();
    popupWindow = new BrowserWindow({
        width: 400, height: 250, frame: false, transparent: true, alwaysOnTop: true,
        webPreferences: { nodeIntegration: true, contextIsolation: false },
        icon: path.join(__dirname, 'assets/icon.png')
    });
    popupWindow.loadURL(`file://${path.join(__dirname, 'alert.html')}?title=${encodeURIComponent(title)}&msg=${encodeURIComponent(msg)}`);
    popupWindow.on('closed', () => { popupWindow = null; });
}

ipcMain.on('close-popup', () => { if (popupWindow) popupWindow.close(); });

function showSystemToast(title, body) {
    if (Notification.isSupported()) {
        new Notification({ title, body, icon: path.join(__dirname, 'assets/icon.png') }).show();
    }
}

function checkAndDownloadUpdate() {
    const updaterExe = path.join(app.getPath('userData'), 'FaceID_Updater_v2.exe');
    if (fs.existsSync(updaterExe)) {
        logToFile("Starting C# Updater sidecar with parameters...");
        const currentExe = process.env.PORTABLE_EXECUTABLE_FILE || app.getPath('exe');
        
        // Truyền: [PID] [Version] [PathToMainExe] [UserDataPath]
        spawn(updaterExe, [
            process.pid.toString(), 
            packageJson.version, 
            currentExe, 
            app.getPath('userData')
        ], {
            detached: true,
            stdio: 'ignore',
            windowsHide: false
        }).unref();
    } else {
        showStyledPopup("Lỗi hệ thống", "Trình cập nhật chưa sẵn sàng. Vui lòng thử lại sau vài giây.");
        compileUpdater(); // Thử biên dịch lại
    }
}

/**
 * Hàm tải file với cơ chế retry giống app Tính lương (v5.0.0)
 */
async function downloadFileWithRetry(url, dest, onProgress, maxRetries = 3) {
    let lastError = null;
    for (let i = 0; i < maxRetries; i++) {
        try {
            if (i > 0) {
                onProgress(-1, `Kết nối bị gián đoạn. Đang thử lại lần ${i}/${maxRetries}...`);
                await new Promise(resolve => setTimeout(resolve, 2000 * i)); // Exponential backoff
            }
            
            await new Promise((resolve, reject) => {
                const protocol = url.startsWith('https') ? https : http;
                const options = {
                    headers: { 'User-Agent': 'FaceID-AutoUpdater' },
                    timeout: 1800000, // 30 phút timeout cho file lớn
                    rejectUnauthorized: false
                };

                const request = protocol.get(url, options, (res) => {
                    if (res.statusCode >= 300 && res.statusCode < 400 && res.headers.location) {
                        // Handle Redirect
                        downloadFileWithRetry(res.headers.location, dest, onProgress, maxRetries - i)
                            .then(resolve).catch(reject);
                        return;
                    }

                    if (res.statusCode !== 200) {
                        reject(new Error(`HTTP ${res.statusCode}`));
                        return;
                    }

                    const totalBytes = parseInt(res.headers['content-length'], 10) || 0;
                    let downloadedBytes = 0;
                    const file = fs.createWriteStream(dest);

                    res.on('data', (chunk) => {
                        downloadedBytes += chunk.length;
                        if (totalBytes > 0) {
                            const percent = Math.round((downloadedBytes / totalBytes) * 100);
                            onProgress(percent);
                        }
                    });

                    res.pipe(file);

                    file.on('error', (err) => {
                        fs.unlink(dest, () => {});
                        reject(err);
                    });

                    file.on('finish', () => {
                        file.close(resolve);
                    });
                });

                request.on('error', (err) => {
                    fs.unlink(dest, () => {});
                    reject(err);
                });

                request.on('timeout', () => {
                    request.destroy();
                    reject(new Error("Timeout (30m)"));
                });
            });
            
            return; // Thành công
        } catch (err) {
            lastError = err;
            console.error(`Download attempt ${i+1} failed:`, err.message);
        }
    }
    throw lastError || new Error("Download failed after retries");
}

async function installUpdate(downloadUrl) {
    if (!app.isPackaged) {
        mainWindow.webContents.send('update-error', 'Không thể cập nhật trong môi trường Develop.');
        return;
    }

    const portableExe = process.env.PORTABLE_EXECUTABLE_FILE || process.execPath;
    const appDir = path.dirname(portableExe);
    const oldFileName = path.basename(portableExe);
    const newExePath = path.join(appDir, 'FaceID_Security_NEW.exe');

    // Dọn dẹp file cũ
    try { if (fs.existsSync(newExePath)) fs.unlinkSync(newExePath); } catch(e) {}

    try {
        await downloadFileWithRetry(downloadUrl, newExePath, (percent, msg) => {
            if (msg) {
                mainWindow.webContents.send('update-progress-msg', msg);
            } else {
                mainWindow.webContents.send('update-progress', Math.min(percent, 99));
            }
        }, 5); // Thử lại 5 lần cho chắc

        // Kiểm tra file sau khi tải
        const stats = fs.statSync(newExePath);
        if (stats.size < 5 * 1024 * 1024) { // Tối thiểu 5MB
            throw new Error(`File tải về không hợp lệ (${(stats.size/1024).toFixed(0)}KB).`);
        }

        mainWindow.webContents.send('update-progress', 100);
        mainWindow.webContents.send('update-progress-msg', "Tải xong! Đang cài đặt ẩn...");

        // SỬ DỤNG POWERSHELL ROBUST (Bắt chước app Tính Lương)
        const escapedNewPath = newExePath.replace(/'/g, "''");
        const escapedOriginalPath = portableExe.replace(/'/g, "''");

        // Script PowerShell: Đợi app tắt, thử copy đè 15 lần, nếu thành công thì mở lại app
        const psCommand = `Start-Sleep -s 1; $success = $false; for ($i=1; $i -le 15; $i++) { try { Copy-Item -Path '${escapedNewPath}' -Destination '${escapedOriginalPath}' -Force -ErrorAction Stop; $success = $true; break; } catch { Start-Sleep -s 1; } } if ($success) { Start-Process -FilePath '${escapedOriginalPath}'; } Remove-Item -Path '${escapedNewPath}' -ErrorAction SilentlyContinue;`;

        const psProc = spawn('powershell.exe', [
            '-NoProfile', 
            '-WindowStyle', 'Hidden', 
            '-Command', `"${psCommand}"`
        ], {
            detached: true,
            stdio: 'ignore',
            windowsHide: true
        });
        psProc.unref();

        // Thoát app
        setTimeout(() => {
            isLocked = false;
            manageKeyGuard(false);
            if (pyProcess) pyProcess.kill();
            app.exit(0);
        }, 1000);

    } catch (err) {
        mainWindow.webContents.send('update-error', 'Lỗi tải xuống: ' + err.message);
        try { if (fs.existsSync(newExePath)) fs.unlinkSync(newExePath); } catch(e) {}
    }
}


ipcMain.on('start-update', (event, { downloadUrl }) => {
    installUpdate(downloadUrl);
});

app.on('before-quit', () => {
    setTaskManagerPolicy(false); // Safety net: Khôi phục Task Manager (v6.1.0)
    if (aiHibernateTimer) { clearTimeout(aiHibernateTimer); aiHibernateTimer = null; }
    shutdownPython();
    manageKeyGuard(false);
    globalShortcut.unregisterAll();
});

app.on('window-all-closed', function () {
    if (process.platform !== 'darwin') app.quit();
});
