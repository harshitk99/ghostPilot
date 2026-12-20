//! Read the text on the monitor under the mouse pointer (DECISIONS X8).
//! The picture stays in memory and is dropped here: only the recognised text leaves this module.
//! Errors are sentences for the user.

use serde::Serialize;
use tauri::{AppHandle, Runtime};

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ScreenText {
    /// one recognised line per row; empty when there is no readable text
    pub text: String,
    pub line_count: u32,
}

#[cfg_attr(not(windows), allow(dead_code))]
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
struct Area {
    left: i32,
    top: i32,
    width: i32,
    height: i32,
}

/// BGRA, top-down
#[cfg_attr(not(windows), allow(dead_code))]
struct Frame {
    area: Area,
    pixels: Vec<u8>,
}

#[cfg_attr(not(windows), allow(dead_code))]
impl Frame {
    /// Paint a screen rectangle black (parts outside the frame are ignored).
    fn blank_out(&mut self, r: Area) {
        let a = self.area;
        let x0 = (r.left - a.left).clamp(0, a.width) as usize;
        let x1 = (r.left - a.left + r.width).clamp(0, a.width) as usize;
        let y0 = (r.top - a.top).clamp(0, a.height) as usize;
        let y1 = (r.top - a.top + r.height).clamp(0, a.height) as usize;
        if x0 >= x1 {
            return;
        }
        for y in y0..y1 {
            let row = y * a.width as usize * 4;
            self.pixels[row + x0 * 4..row + x1 * 4].fill(0);
        }
    }

    /// Nothing but black: protected video, a sleeping display or a secure desktop.
    fn is_black(&self) -> bool {
        self.pixels.as_chunks::<4>().0.iter().all(|p| p[0] < 8 && p[1] < 8 && p[2] < 8)
    }

    fn make_opaque(&mut self) {
        for p in self.pixels.as_chunks_mut::<4>().0 {
            p[3] = 255;
        }
    }

    /// Shrink by a whole factor (box average) until both sides fit the recogniser's limit.
    fn fit(self, max_side: i32) -> Frame {
        let (w, h) = (self.area.width, self.area.height);
        let max_side = max_side.max(1);
        let f = (w.max(h) + max_side - 1) / max_side;
        if f <= 1 {
            return self;
        }
        let (nw, nh) = ((w / f).max(1), (h / f).max(1));
        let mut pixels = Vec::with_capacity((nw * nh * 4) as usize);
        for y in 0..nh {
            for x in 0..nw {
                let mut sum = [0u32; 4];
                let mut n = 0;
                for sy in (y * f)..((y + 1) * f).min(h) {
                    for sx in (x * f)..((x + 1) * f).min(w) {
                        let i = ((sy * w + sx) * 4) as usize;
                        for (s, v) in sum.iter_mut().zip(&self.pixels[i..i + 4]) {
                            *s += u32::from(*v);
                        }
                        n += 1;
                    }
                }
                pixels.extend(sum.map(|s| (s / n) as u8));
            }
        }
        Frame { area: Area { width: nw, height: nh, ..self.area }, pixels }
    }
}

#[cfg(windows)]
mod win {
    use super::{Area, Frame, ScreenText};
    use windows::core::HSTRING;
    use windows::Globalization::Language;
    use windows::Graphics::Imaging::{BitmapPixelFormat, SoftwareBitmap};
    use windows::Media::Ocr::OcrEngine;
    use windows::Security::Cryptography::CryptographicBuffer;
    use windows::Win32::Foundation::{HWND, POINT, RECT};
    use windows::Win32::Graphics::Gdi::{
        BitBlt, CreateCompatibleBitmap, CreateCompatibleDC, DeleteDC, DeleteObject, GetDC, GetDIBits, GetMonitorInfoW,
        MonitorFromPoint, ReleaseDC, SelectObject, BITMAPINFO, BITMAPINFOHEADER, BI_RGB, DIB_RGB_COLORS,
        MONITORINFO, MONITOR_DEFAULTTONEAREST, SRCCOPY,
    };
    use windows::Win32::UI::WindowsAndMessaging::{GetCursorPos, GetWindowRect};

    const NO_CAPTURE: &str = "Windows did not allow a picture of this screen (is the PC locked or showing an admin prompt?)";

    impl From<RECT> for Area {
        fn from(r: RECT) -> Self {
            Area { left: r.left, top: r.top, width: r.right - r.left, height: r.bottom - r.top }
        }
    }

    pub fn monitor_under_cursor() -> Result<Area, String> {
        let mut p = POINT::default();
        let mut info = MONITORINFO { cbSize: std::mem::size_of::<MONITORINFO>() as u32, ..Default::default() };
        // SAFETY: valid out pointers; DEFAULTTONEAREST always yields a monitor while a display is connected.
        let ok = unsafe {
            GetCursorPos(&mut p).map_err(|_| NO_CAPTURE.to_string())?;
            GetMonitorInfoW(MonitorFromPoint(p, MONITOR_DEFAULTTONEAREST), &mut info).as_bool()
        };
        let area = Area::from(info.rcMonitor);
        if !ok || area.width <= 0 || area.height <= 0 {
            return Err("No monitor found".into());
        }
        Ok(area)
    }

    pub fn window_area(raw: isize) -> Option<Area> {
        let mut r = RECT::default();
        // SAFETY: valid out pointer; a stale hwnd returns an error.
        unsafe { GetWindowRect(HWND(raw as *mut _), &mut r) }.ok()?;
        Some(r.into())
    }

    pub fn grab(area: Area) -> Result<Frame, String> {
        let mut pixels = vec![0u8; area.width as usize * area.height as usize * 4];
        let mut info = BITMAPINFO {
            bmiHeader: BITMAPINFOHEADER {
                biSize: std::mem::size_of::<BITMAPINFOHEADER>() as u32,
                biWidth: area.width,
                biHeight: -area.height, // top-down
                biPlanes: 1,
                biBitCount: 32,
                biCompression: BI_RGB.0,
                ..Default::default()
            },
            ..Default::default()
        };
        // SAFETY: every handle is released below; `pixels` holds height rows of width 32-bit pixels.
        let ok = unsafe {
            let screen = GetDC(None);
            let mem = CreateCompatibleDC(Some(screen));
            let bmp = CreateCompatibleBitmap(screen, area.width, area.height);
            let old = SelectObject(mem, bmp.into());
            let copied =
                BitBlt(mem, 0, 0, area.width, area.height, Some(screen), area.left, area.top, SRCCOPY).is_ok();
            // GetDIBits needs the bitmap deselected
            SelectObject(mem, old);
            let rows = GetDIBits(
                mem,
                bmp,
                0,
                area.height as u32,
                Some(pixels.as_mut_ptr().cast()),
                &mut info,
                DIB_RGB_COLORS,
            );
            let _ = DeleteObject(bmp.into());
            let _ = DeleteDC(mem);
            ReleaseDC(None, screen);
            copied && rows == area.height
        };
        if ok {
            Ok(Frame { area, pixels })
        } else {
            Err(NO_CAPTURE.into())
        }
    }

    pub fn recognise(frame: Frame) -> Result<ScreenText, String> {
        let fail = |e: windows::core::Error| format!("Windows could not read the text on screen: {}", e.message());
        let engine = OcrEngine::TryCreateFromUserProfileLanguages()
            .or_else(|_| OcrEngine::TryCreateFromLanguage(&Language::CreateLanguage(&HSTRING::from("en-US"))?))
            .map_err(|_| {
                "Windows has no text recognition for your language. Add English under Settings, Time & language, Language"
                    .to_string()
            })?;
        let max = OcrEngine::MaxImageDimension().map_err(fail)?;
        let mut frame = frame.fit(i32::try_from(max).unwrap_or(i32::MAX));
        frame.make_opaque();
        let buffer = CryptographicBuffer::CreateFromByteArray(&frame.pixels).map_err(fail)?;
        let bitmap = SoftwareBitmap::CreateCopyFromBuffer(
            &buffer,
            BitmapPixelFormat::Bgra8,
            frame.area.width,
            frame.area.height,
        )
        .map_err(fail)?;
        let result = engine.RecognizeAsync(&bitmap).and_then(|op| op.join()).map_err(fail)?;
        let mut lines = Vec::new();
        for line in result.Lines().map_err(fail)? {
            let text = line.Text().map_err(fail)?.to_string_lossy();
            if !text.trim().is_empty() {
                lines.push(text.trim().to_string());
            }
        }
        Ok(ScreenText { line_count: lines.len() as u32, text: lines.join("\n") })
    }
}

#[cfg(windows)]
pub async fn read_text<R: Runtime>(app: AppHandle<R>) -> Result<ScreenText, String> {
    // Windows leaves our windows out of the picture when they are excluded from capture. When they are not
    // (Windows before 2004), cover them so the model never reads its own earlier answers.
    let own = crate::window::capturable_windows(&app);
    tauri::async_runtime::spawn_blocking(move || {
        let mut frame = win::grab(win::monitor_under_cursor()?)?;
        if frame.is_black() {
            return Err("This screen can't be read: it is black or its content is protected".to_string());
        }
        for area in own.into_iter().filter_map(win::window_area) {
            frame.blank_out(area);
        }
        win::recognise(frame)
    })
    .await
    .map_err(|_| "Reading the screen failed".to_string())?
}

#[cfg(not(windows))]
pub async fn read_text<R: Runtime>(_app: AppHandle<R>) -> Result<ScreenText, String> {
    Err("Reading the screen is only available on Windows".into())
}

#[cfg(test)]
mod tests {
    use super::*;

    fn frame(left: i32, top: i32, width: i32, height: i32, v: u8) -> Frame {
        Frame { area: Area { left, top, width, height }, pixels: vec![v; (width * height * 4) as usize] }
    }

    #[test]
    fn blanks_only_the_overlap_on_a_monitor_left_of_the_primary() {
        let mut f = frame(-100, 0, 100, 10, 200);
        f.blank_out(Area { left: -10, top: -5, width: 50, height: 10 });
        assert_eq!(f.pixels.as_chunks::<4>().0.iter().filter(|p| p[0] == 0).count(), 10 * 5);
        assert_eq!(f.pixels[89 * 4], 200);
        assert_eq!(f.pixels[90 * 4], 0);
        // a window on another monitor changes nothing
        let mut g = frame(-100, 0, 100, 10, 200);
        g.blank_out(Area { left: 500, top: 0, width: 50, height: 10 });
        assert!(g.pixels.iter().all(|v| *v == 200));
    }

    #[test]
    fn black_means_black_not_dark() {
        assert!(frame(0, 0, 4, 4, 0).is_black());
        let mut dark = frame(0, 0, 4, 4, 0);
        dark.pixels[20] = 30;
        assert!(!dark.is_black());
    }

    #[test]
    fn shrinks_only_when_too_large() {
        let same = frame(0, 0, 40, 20, 90).fit(40);
        assert_eq!((same.area.width, same.area.height), (40, 20));
        let small = frame(0, 0, 41, 20, 90).fit(40);
        assert_eq!((small.area.width, small.area.height), (20, 10));
        assert_eq!(small.pixels.len(), 20 * 10 * 4);
        assert!(small.pixels.iter().all(|v| *v == 90));
    }

    /// Renders text with GDI and reads it back, so the whole recogniser path runs without a visible screen.
    #[cfg(windows)]
    #[test]
    fn recognises_rendered_text() {
        use windows::Win32::Foundation::RECT;
        use windows::Win32::Graphics::Gdi::*;
        let (w, h) = (900, 160);
        let mut pixels = vec![0u8; (w * h * 4) as usize];
        // SAFETY: plain GDI drawing into our own bitmap; handles are released.
        unsafe {
            let screen = GetDC(None);
            let mem = CreateCompatibleDC(Some(screen));
            let bmp = CreateCompatibleBitmap(screen, w, h);
            let old = SelectObject(mem, bmp.into());
            FillRect(mem, &RECT { left: 0, top: 0, right: w, bottom: h }, HBRUSH(GetStockObject(WHITE_BRUSH).0));
            let font = CreateFontW(
                48, 0, 0, 0, 400, 0, 0, 0, DEFAULT_CHARSET, OUT_DEFAULT_PRECIS, CLIP_DEFAULT_PRECIS,
                CLEARTYPE_QUALITY, 0, windows::core::w!("Segoe UI"),
            );
            let old_font = SelectObject(mem, font.into());
            let text: Vec<u16> = "Revenue grew in Europe".encode_utf16().collect();
            let _ = TextOutW(mem, 30, 40, &text);
            SelectObject(mem, old_font);
            SelectObject(mem, old);
            let mut info = BITMAPINFO::default();
            info.bmiHeader.biSize = std::mem::size_of::<BITMAPINFOHEADER>() as u32;
            info.bmiHeader.biWidth = w;
            info.bmiHeader.biHeight = -h;
            info.bmiHeader.biPlanes = 1;
            info.bmiHeader.biBitCount = 32;
            GetDIBits(mem, bmp, 0, h as u32, Some(pixels.as_mut_ptr().cast()), &mut info, DIB_RGB_COLORS);
            let _ = DeleteObject(font.into());
            let _ = DeleteObject(bmp.into());
            let _ = DeleteDC(mem);
            ReleaseDC(None, screen);
        }
        let out = win::recognise(Frame { area: Area { left: 0, top: 0, width: w, height: h }, pixels }).unwrap();
        assert_eq!(out.line_count, 1);
        assert!(out.text.contains("Revenue grew"), "read: {}", out.text);
    }

    /// Real monitor, by hand: `cargo test --release real_monitor -- --ignored --nocapture`. Prints sizes only, never text.
    #[cfg(windows)]
    #[test]
    #[ignore = "reads the real screen"]
    fn real_monitor() {
        let t = std::time::Instant::now();
        let frame = win::grab(win::monitor_under_cursor().unwrap()).unwrap();
        let grabbed = t.elapsed();
        let (area, black) = (frame.area, frame.is_black());
        let out = win::recognise(frame).unwrap();
        println!(
            "{area:?} black={black} grab={grabbed:?} total={:?} lines={} chars={}",
            t.elapsed(),
            out.line_count,
            out.text.len()
        );
    }
}
