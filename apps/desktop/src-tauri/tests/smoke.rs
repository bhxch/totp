//! 最小集成测试占位：存在 tests/ 目标使 build.rs 的 cargo:rustc-link-arg-tests
//! 指令生效（cargo 要求包内确有 test target）；真实断言由 src 内 lib 单元测试承担。

#[test]
fn smoke_manifest_gate() {
    assert!(true);
}
