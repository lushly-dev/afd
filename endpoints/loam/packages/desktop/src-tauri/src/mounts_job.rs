//! Windows job object containment for desktop `stdio` mount children (#3860).
//!
//! Each `stdio` mount child is spawned suspended (`CREATE_NO_WINDOW | CREATE_SUSPENDED`), assigned
//! to an anonymous job object configured with `JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE`, and only then
//! resumed, so no descendant can be created outside the job. Dropping [`JobObject`] closes the
//! handle and terminates every surviving process in the tree, even if the direct child already exited.

use crate::mounts::UNREACHABLE;
use std::ptr::null;
use tokio::process::Child;
use windows_sys::Win32::Foundation::{CloseHandle, HANDLE, INVALID_HANDLE_VALUE};
use windows_sys::Win32::System::Diagnostics::ToolHelp::{
    CreateToolhelp32Snapshot, TH32CS_SNAPTHREAD, THREADENTRY32, Thread32First, Thread32Next,
};
use windows_sys::Win32::System::JobObjects::{
    AssignProcessToJobObject, CreateJobObjectW, JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE,
    JOBOBJECT_EXTENDED_LIMIT_INFORMATION, JobObjectExtendedLimitInformation,
    SetInformationJobObject,
};
use windows_sys::Win32::System::Threading::{OpenThread, ResumeThread, THREAD_SUSPEND_RESUME};

pub(super) struct JobObject(HANDLE);

// SAFETY: A Win32 job object handle is a kernel object handle that can safely be moved across
// threads and closed from any thread; it is held inside `StdioChild` behind a `Mutex`.
unsafe impl Send for JobObject {}

impl Drop for JobObject {
    fn drop(&mut self) {
        if !self.0.is_null() {
            // SAFETY: `self.0` was created by `CreateJobObjectW` and is closed once here; with
            // `JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE`, closing the last handle terminates the child
            // and every descendant process in the job.
            unsafe {
                CloseHandle(self.0);
            }
        }
    }
}

/// Creates an anonymous Windows job object configured with `JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE`
/// and assigns `child` to it so every grandchild terminates when the mount closes or the app exits.
pub(super) fn assign_kill_on_close_job(child: &Child) -> Result<JobObject, &'static str> {
    let proc_handle = child.raw_handle().ok_or(UNREACHABLE)? as HANDLE;
    // SAFETY: `CreateJobObjectW` with null security attributes and null name creates an anonymous job object.
    let job = unsafe { CreateJobObjectW(null(), null()) };
    if job.is_null() {
        return Err(UNREACHABLE);
    }
    // SAFETY: `JOBOBJECT_EXTENDED_LIMIT_INFORMATION` is a plain Win32 struct; zero-initialization is valid.
    let mut info: JOBOBJECT_EXTENDED_LIMIT_INFORMATION = unsafe { std::mem::zeroed() };
    info.BasicLimitInformation.LimitFlags = JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE;
    // SAFETY: `job` is a live job handle and `info` has the exact size for `JobObjectExtendedLimitInformation`.
    let configured = unsafe {
        SetInformationJobObject(
            job,
            JobObjectExtendedLimitInformation,
            (&info as *const JOBOBJECT_EXTENDED_LIMIT_INFORMATION).cast(),
            std::mem::size_of::<JOBOBJECT_EXTENDED_LIMIT_INFORMATION>() as u32,
        )
    };
    if configured == 0 {
        // SAFETY: `job` is a valid handle returned by `CreateJobObjectW`.
        unsafe { CloseHandle(job) };
        return Err(UNREACHABLE);
    }
    // SAFETY: `job` and `proc_handle` are valid live kernel handles.
    let assigned = unsafe { AssignProcessToJobObject(job, proc_handle) };
    if assigned == 0 {
        // SAFETY: `job` is a valid handle returned by `CreateJobObjectW`.
        unsafe { CloseHandle(job) };
        return Err(UNREACHABLE);
    }
    Ok(JobObject(job))
}

/// Resumes the suspended primary thread of a newly spawned Windows child after it has been
/// assigned to its kill-on-close job object, eliminating any spawn-to-assign race window.
pub(super) fn resume_process_threads(pid: Option<u32>) -> Result<(), &'static str> {
    let pid = pid.ok_or(UNREACHABLE)?;
    // SAFETY: `TH32CS_SNAPTHREAD` snapshots system threads; the returned handle is closed below.
    let snapshot = unsafe { CreateToolhelp32Snapshot(TH32CS_SNAPTHREAD, 0) };
    if snapshot.is_null() || snapshot == INVALID_HANDLE_VALUE {
        return Err(UNREACHABLE);
    }
    // SAFETY: `THREADENTRY32` is a plain Win32 struct; `dwSize` is set before `Thread32First`.
    let mut entry: THREADENTRY32 = unsafe { std::mem::zeroed() };
    entry.dwSize = std::mem::size_of::<THREADENTRY32>() as u32;
    let mut resumed = 0usize;
    // SAFETY: `snapshot` is a valid ToolHelp handle and `entry.dwSize` matches `THREADENTRY32`.
    let mut ok = unsafe { Thread32First(snapshot, &mut entry) };
    while ok != 0 {
        if entry.th32OwnerProcessID == pid {
            // SAFETY: `entry.th32ThreadID` belongs to our newly spawned suspended child `pid`.
            let thread = unsafe { OpenThread(THREAD_SUSPEND_RESUME, 0, entry.th32ThreadID) };
            if thread.is_null() {
                // SAFETY: `snapshot` is a valid ToolHelp handle.
                unsafe { CloseHandle(snapshot) };
                return Err(UNREACHABLE);
            }
            // SAFETY: `thread` is a valid handle opened with `THREAD_SUSPEND_RESUME`.
            let prev = unsafe { ResumeThread(thread) };
            // SAFETY: `thread` is closed once here.
            unsafe { CloseHandle(thread) };
            if prev == u32::MAX {
                // SAFETY: `snapshot` is a valid ToolHelp handle.
                unsafe { CloseHandle(snapshot) };
                return Err(UNREACHABLE);
            }
            resumed += 1;
        }
        // SAFETY: `snapshot` is a valid ToolHelp handle and `entry` is initialized.
        ok = unsafe { Thread32Next(snapshot, &mut entry) };
    }
    // SAFETY: `snapshot` is closed once here.
    unsafe { CloseHandle(snapshot) };
    if resumed == 0 {
        return Err(UNREACHABLE);
    }
    Ok(())
}
