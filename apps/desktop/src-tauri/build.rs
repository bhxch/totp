fn main() {
    // 测试二进制 Common-Controls v6 manifest（Windows，2026-11-28 依赖升级批实证）：
    // tauri(default) 经 common-controls-v6 feature 让 tauri-runtime-wry dialog 模块
    // 静态导入 comctl32!TaskDialogIndirect——该导出只存在于 v6 side-by-side 程序集，
    // 裸测试 exe 无 manifest 时 loader 绑默认 comctl32 5.82 → STATUS_ENTRYPOINT_NOT_FOUND
    // (0xC0000139) 启动即死。cargo 无「仅测试目标」链接参数通道（rustc-link-arg-tests
    // 实证不覆盖 lib 单元测试二进制），故用 rustc-link-arg（kind=All）统一嵌入，
    // bins 同步停用 tauri-build 的资源 manifest——同一份 v6 内容（tauri-build 默认
    // windows-app-manifest.xml 即纯 v6 依赖声明，tests.manifest 与之同语义）改走
    // 链接器通道，避免 RT_MANIFEST 重复嵌入（LNK1123 实证）；路径 build.rs 现场
    // 折算绝对路径（MANIFESTINPUT 按链接器 cwd 解析，相对路径不可靠；CI 构建矩阵
    // 同样成立）。
    #[cfg(target_os = "windows")]
    let result = {
        let manifest = std::path::Path::new(env!("CARGO_MANIFEST_DIR"))
            .join("tests.manifest")
            .to_string_lossy()
            .replace('\\', "/");
        println!("cargo:rustc-link-arg=/MANIFEST:EMBED");
        println!("cargo:rustc-link-arg=/MANIFESTINPUT:{manifest}");
        tauri_build::try_build(
            tauri_build::Attributes::default()
                .windows_attributes(tauri_build::WindowsAttributes::new_without_app_manifest()),
        )
    };
    #[cfg(not(target_os = "windows"))]
    let result = tauri_build::try_build(tauri_build::Attributes::default());
    if let Err(err) = result {
        panic!("tauri-build failed: {err:#}");
    }
}
