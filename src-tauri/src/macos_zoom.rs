//! macOS 标题栏双击「放大 / 还原」动画优化。
//!
//! 背景：AppKit 默认的窗口 zoom 动画只驱动窗口外框，动画期间 WKWebView 拿不到逐帧的尺寸变化，
//! 页面要等动画结束才重排一次——表现为先露出大片白底 / 内容停在旧尺寸，最后「啪」地跳一下
//! （WebKit bug 323132、tauri#14288）。
//!
//! 做法：接管 `NSWindowDelegate` 的 `windowShouldZoom:toFrame:`（返回 NO 取消系统默认动画），
//! 改为用 `NSAnimationContext` + `window.animator().setFrame:display:` 异步逐帧修改窗口 frame。
//! 这样 contentView / WKWebView 的 autoresizing 每一帧都会跟着窗口走，页面实时重排，
//! 放大与还原都平滑连贯；同时仍保留系统原生的标题栏、红绿灯按钮与窗口圆角。

use std::cell::{Cell, RefCell};
use std::ffi::c_void;
use std::sync::atomic::{AtomicUsize, Ordering};
use std::time::{Duration, Instant};

use objc2::ffi::{class_addMethod, class_replaceMethod};
use objc2::msg_send;
use objc2::runtime::{AnyClass, AnyObject, Imp, Sel};
use objc2::sel;
use objc2_app_kit::{
    NSAnimatablePropertyContainer, NSAnimationContext, NSEvent, NSEventType, NSWindow,
};
use objc2_foundation::{NSPoint, NSRect};

thread_local! {
    /// 放大前保存的窗口 frame（Cocoa 屏幕坐标）。Some 表示当前处于「已放大」状态，下次双击还原到它。
    static SAVED_FRAME: RefCell<Option<NSRect>> = const { RefCell::new(None) };
    /// 上次动画开始时间：动画进行中再次双击直接忽略，避免把动画中途的 frame 当成还原目标
    static LAST_ANIM: Cell<Option<Instant>> = const { Cell::new(None) };
    /// 主窗口指针，供 Overlay 标题栏事件 hook 计算坐标与执行动画
    static MAIN_WINDOW: Cell<*mut NSWindow> = const { Cell::new(std::ptr::null_mut()) };
    /// 上一次标题栏点击的时间与窗口内坐标，用于原生层识别双击
    static LAST_DOWN: Cell<Option<(Instant, NSPoint)>> = const { Cell::new(None) };
}

/// 保存 tao 原 `sendEvent:` 实现，非标题栏双击事件全部原样透传
static ORIG_SEND_EVENT: AtomicUsize = AtomicUsize::new(0);

/// 自绘标题栏命中高度（与 CSS `.titlebar.macos` 一致）
const TITLEBAR_HIT_HEIGHT: f64 = 28.0;
/// 左上角留给系统红绿灯按钮的宽度，避免干扰红绿灯单击/双击
const TRAFFIC_LIGHT_WIDTH: f64 = 78.0;
/// 系统双击时间间隔与位移容差
const DOUBLE_CLICK_GAP: Duration = Duration::from_millis(350);
const DOUBLE_CLICK_DIST: f64 = 14.0;

/// 缩放动画时长（秒），与 macOS 原生 zoom 动画节奏接近
const ZOOM_DURATION: f64 = 0.26;
/// 动画时长 + 少量余量；期间重复触发视为同一次双击的连带事件
const ANIM_GUARD: Duration = Duration::from_millis(320);

/// 给主窗口当前 delegate 的类动态补上 `windowShouldZoom:toFrame:` 实现。
///
/// # Safety
/// 必须在主线程、窗口创建完成之后调用；`ns_window` 必须是有效的 NSWindow 指针。
pub unsafe fn install(ns_window: *mut c_void) {
    let window = ns_window as *mut NSWindow;
    if window.is_null() {
        return;
    }
    MAIN_WINDOW.with(|w| w.set(window));
    // Overlay 模式下原生标题栏不接收点击，必须在 NSWindow.sendEvent: 层接管双击
    install_send_event_hook(window);
    let delegate: *mut AnyObject = msg_send![window, delegate];
    if delegate.is_null() {
        return;
    }
    let cls: &AnyClass = (*delegate).class();
    let sel = sel!(windowShouldZoom:toFrame:);
    if cls.instance_method(sel).is_some() {
        // 已有实现（重复安装，或系统/tao 之后自己补上了），不覆盖
        return;
    }
    // BOOL windowShouldZoom:(NSWindow *)window toFrame:(NSRect)newFrame
    // 64 位 macOS 上 NSRect 即 CGRect：{CGRect={CGPoint=dd}{CGSize=dd}}
    let types = c"c@:@{CGRect={CGPoint=dd}{CGSize=dd}}".as_ptr();
    let imp: Imp = std::mem::transmute::<*const (), Imp>(window_should_zoom as *const ());
    class_addMethod(cls as *const AnyClass as *mut AnyClass, sel, imp, types);
}

/// 替换 tao 主窗口类 `TaoWindow` 的 `sendEvent:`，在事件进入 WKWebView 之前接管标题栏双击。
///
/// # Safety
/// 必须在主线程、窗口创建完成之后调用（`MAIN_WINDOW` 已设置）。
unsafe fn install_send_event_hook(window: *mut NSWindow) {
    let cls: &AnyClass = (*window).class();
    let cls = cls as *const AnyClass as *mut AnyClass;
    let sel = sel!(sendEvent:);
    let imp: Imp = std::mem::transmute::<*const (), Imp>(patched_send_event as *const ());
    // void sendEvent:(NSEvent *)event
    let replaced = class_replaceMethod(cls, sel, imp, c"v@:@".as_ptr());
    let hook_addr = imp as usize;
    // 优先用被替换掉的实现；若该类本身未实现（继承自父类），向上查找第一个非本 hook 的实现
    let orig = replaced.or_else(|| {
        let mut cur = objc2::ffi::class_getSuperclass(cls as *const AnyClass);
        while !cur.is_null() {
            let method = objc2::ffi::class_getInstanceMethod(cur, sel);
            if !method.is_null() {
                if let Some(orig_imp) = objc2::ffi::method_getImplementation(method) {
                    if orig_imp as usize != hook_addr {
                        return Some(orig_imp);
                    }
                }
            }
            cur = objc2::ffi::class_getSuperclass(cur);
        }
        None
    });
    if let Some(orig) = orig {
        ORIG_SEND_EVENT.store(orig as usize, Ordering::Relaxed);
    }
}

/// `TaoWindow.sendEvent:` 的替身：只截获 Overlay 自绘标题栏内的左键双击，
/// 其余事件全部透传给 tao 原实现，不影响红绿灯、版本号点击弹窗与页面交互。
unsafe extern "C-unwind" fn patched_send_event(
    this: *mut AnyObject,
    cmd: Sel,
    event: *mut NSEvent,
) {
    if !event.is_null() {
        let ev = &*event;
        if ev.r#type() == NSEventType::LeftMouseDown {
            let point = ev.locationInWindow();
            let frame = MAIN_WINDOW.with(|w| w.get().as_ref()).map(|w| w.frame());
            if let Some(frame) = frame {
                let from_top = frame.size.height - point.y;
                if (0.0..=TITLEBAR_HIT_HEIGHT).contains(&from_top) && point.x >= TRAFFIC_LIGHT_WIDTH
                {
                    // 系统 clickCount 与自维护时间/距离双重判定
                    let now = Instant::now();
                    let native_double = ev.clickCount() >= 2;
                    let manual_double = LAST_DOWN.with(|last| match last.get() {
                        Some((t, prev)) => {
                            let close = now.duration_since(t) < DOUBLE_CLICK_GAP
                                && (point.x - prev.x).abs() <= DOUBLE_CLICK_DIST
                                && (point.y - prev.y).abs() <= DOUBLE_CLICK_DIST;
                            last.set(Some((now, point)));
                            close
                        }
                        None => {
                            last.set(Some((now, point)));
                            false
                        }
                    });
                    if native_double || manual_double {
                        LAST_DOWN.with(|last| last.set(None));
                        if let Some(win) = MAIN_WINDOW.with(|w| w.get().as_ref()) {
                            toggle_zoom(win, None);
                        }
                        return;
                    }
                }
            }
        }
    }

    let orig = ORIG_SEND_EVENT.load(Ordering::Relaxed);
    if orig != 0 {
        let f: unsafe extern "C-unwind" fn(*mut AnyObject, Sel, *mut NSEvent) =
            std::mem::transmute(orig);
        f(this, cmd, event);
    }
}

/// `windowShouldZoom:toFrame:` 的替代实现：不交给 AppKit 做 zoom，自己异步动画窗口 frame。
unsafe extern "C-unwind" fn window_should_zoom(
    _this: *mut AnyObject,
    _cmd: Sel,
    window: *mut NSWindow,
    proposed_frame: NSRect,
) -> i8 {
    if window.is_null() {
        return 1;
    }
    toggle_zoom(&*window, Some(proposed_frame));
    // 返回 NO：取消 AppKit 默认的 zoom 动画
    0
}

/// 前端双击自绘标题栏时调用：沿用同一套平滑放大 / 还原动画与 ANIM_GUARD 防抖。
///
/// # Safety
/// 必须在主线程、窗口创建完成之后调用；`ns_window` 必须是有效的 NSWindow 指针。
pub unsafe fn zoom_from_command(ns_window: *mut c_void) {
    let window = ns_window as *mut NSWindow;
    if window.is_null() {
        return;
    }
    toggle_zoom(&*window, None);
}

/// 放大 / 还原切换；`proposed_frame` 为 AppKit 给出的标准放大 frame，
/// 前端双击触发时传 None，改用 `NSWindow::zoom:` 的等效目标（屏幕可见框架）。
unsafe fn toggle_zoom(window: &NSWindow, proposed_frame: Option<NSRect>) {
    // 动画进行中忽略重复触发，保持目标 frame 稳定
    let animating = LAST_ANIM.with(|last| {
        last.get()
            .map(|t| t.elapsed() < ANIM_GUARD)
            .unwrap_or(false)
    });
    if animating {
        return;
    }

    let current = window.frame();
    let saved = SAVED_FRAME.with(|s| *s.borrow());
    let target = match saved {
        // 已放大：还原到放大前的位置与尺寸
        Some(prev) => {
            SAVED_FRAME.with(|s| *s.borrow_mut() = None);
            prev
        }
        // 未放大：放大到标准 frame（自动避开菜单栏与 Dock）
        None => {
            let zoom_frame = match proposed_frame {
                Some(f) => f,
                None => window_zoom_frame(window),
            };
            SAVED_FRAME.with(|s| *s.borrow_mut() = Some(current));
            zoom_frame
        }
    };

    LAST_ANIM.with(|last| last.set(Some(Instant::now())));
    animate_to(window, target);
}

/// 自绘标题栏双击时计算等效于 AppKit `zoom:` 的目标 frame：
/// 直接放大到当前屏幕的 visibleFrame（避开菜单栏与 Dock）。
unsafe fn window_zoom_frame(window: &NSWindow) -> NSRect {
    let Some(screen) = window.screen() else {
        return window.frame();
    };
    screen.visibleFrame()
}

unsafe fn animate_to(window: &NSWindow, target: NSRect) {
    NSAnimationContext::beginGrouping();
    let ctx = NSAnimationContext::currentContext();
    ctx.setDuration(ZOOM_DURATION);
    // animator 代理会在当前 NSAnimationContext 里逐帧插值 frame，
    // 每一帧都会触发窗口 resize → contentView / WKWebView autoresize → 页面实时重排
    let animator = window.animator();
    animator.setFrame_display(target, true);
    NSAnimationContext::endGrouping();
}
