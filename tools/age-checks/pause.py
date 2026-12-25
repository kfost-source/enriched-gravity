# Freezes a process (one of these checks) for some seconds, as a sleep of its computer would.
import os, signal, sys, time
pid, seconds = int(sys.argv[1]), float(sys.argv[2])
if os.name != "nt":
    os.kill(pid, signal.SIGSTOP)
    try: time.sleep(seconds)
    finally: os.kill(pid, signal.SIGCONT)
else:
    import ctypes
    k = ctypes.windll.kernel32; k.OpenProcess.restype = ctypes.c_void_p; h = ctypes.c_void_p(k.OpenProcess(0x0800, False, pid)); assert h.value
    n = ctypes.windll.ntdll
    assert n.NtSuspendProcess(h) == 0
    try: time.sleep(seconds)
    finally: n.NtResumeProcess(h)
