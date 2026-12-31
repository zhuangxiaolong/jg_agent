//! Windows Job Object 绑定：确保 Sidecar 异常退出时系统自动回收整个进程树（含 localharness.exe）。

#[cfg(windows)]
pub fn bind_windows_job() -> Result<(), String> {
    use std::ffi::c_void;
    use std::mem::size_of;
    use std::ptr::null;
    use windows_sys::Win32::Foundation::CloseHandle;
    use windows_sys::Win32::System::JobObjects::{
        AssignProcessToJobObject, CreateJobObjectW, JobObjectExtendedLimitInformation,
        SetInformationJobObject, JOBOBJECT_EXTENDED_LIMIT_INFORMATION,
        JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE,
    };
    use windows_sys::Win32::System::Threading::GetCurrentProcess;

    unsafe {
        let handle = CreateJobObjectW(null(), null());
        if handle.is_null() {
            return Err("CreateJobObjectW 失败".into());
        }
        let mut limits: JOBOBJECT_EXTENDED_LIMIT_INFORMATION = std::mem::zeroed();
        limits.BasicLimitInformation.LimitFlags = JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE;
        let ok_set = SetInformationJobObject(
            handle,
            JobObjectExtendedLimitInformation,
            &limits as *const _ as *const c_void,
            size_of::<JOBOBJECT_EXTENDED_LIMIT_INFORMATION>() as u32,
        );
        if ok_set == 0 {
            CloseHandle(handle);
            return Err("SetInformationJobObject 失败".into());
        }
        let ok_assign = AssignProcessToJobObject(handle, GetCurrentProcess());
        if ok_assign == 0 {
            CloseHandle(handle);
            return Err("AssignProcessToJobObject 失败".into());
        }
        // 句柄保持打开，由操作系统在进程退出时关闭并自动回收子进程树。
    }
    Ok(())
}

#[cfg(not(windows))]
pub fn bind_windows_job() -> Result<(), String> {
    Ok(())
}
