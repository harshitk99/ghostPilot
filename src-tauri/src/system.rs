//! Windows build check. WDA_EXCLUDEFROMCAPTURE needs Windows 10 2004 (build 19041) or later.

pub const MIN_STEALTH_BUILD: u32 = 19041;

pub fn stealth_supported(build: u32) -> bool {
    build >= MIN_STEALTH_BUILD
}

/// Real OS build number (RtlGetVersion is not affected by manifest-based version lies). 0 if unknown.
#[cfg(windows)]
pub fn windows_build() -> u32 {
    use windows::Wdk::System::SystemServices::RtlGetVersion;
    use windows::Win32::System::SystemInformation::OSVERSIONINFOW;

    let mut info = OSVERSIONINFOW {
        dwOSVersionInfoSize: std::mem::size_of::<OSVERSIONINFOW>() as u32,
        ..Default::default()
    };
    // SAFETY: `info` is a valid, correctly sized OSVERSIONINFOW.
    let status = unsafe { RtlGetVersion(&mut info) };
    if status.is_ok() {
        info.dwBuildNumber
    } else {
        0
    }
}

#[cfg(not(windows))]
pub fn windows_build() -> u32 {
    0
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn stealth_threshold() {
        assert!(!stealth_supported(0));
        assert!(!stealth_supported(18363)); // 1909
        assert!(!stealth_supported(19040));
        assert!(stealth_supported(19041)); // 2004
        assert!(stealth_supported(22631)); // Windows 11 23H2
        assert!(stealth_supported(26200));
    }

    #[cfg(windows)]
    #[test]
    fn reads_a_real_build_number() {
        assert!(windows_build() > 10_000);
    }
}
