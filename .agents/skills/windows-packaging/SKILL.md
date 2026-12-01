---
name: windows-packaging
description: >-
  Network Prism Windows 데스크톱 앱(.exe / NSIS / MSI)의 빌드, UAC 관리자 권한
  매니페스트 구성, 릴리스 최적화 및 배포 전 스모크 테스트 절차를 안내한다.
  /windows-packaging 슬래시 커맨드로도 호출할 수 있다.
---

# Windows Packaging — Tauri v2 빌드 및 권한 배포 가이드

이 스킬은 **Network Prism**을 Windows 실행 파일 및 설치 프로그램으로 빌드하고, 패킷 캡처 권한(UAC)과 실행 환경을 점검할 때 따른다.

## 1. 사전 빌드 환경 확인

빌드 전 아래 도구가 정상 인식되는지 확인한다:
- **Rust MSVC 툴체인**: `rustc -Vv` 결과 호스트가 `x86_64-pc-windows-msvc`인지 확인.
- **프론트엔드**: `pnpm --version` 확인.
- **WebView2 런타임**: Windows 10/11 기본 탑재 또는 `tauri.conf.json`의 `bundle.windows.webviewInstallMode` 설정 확인.

## 2. Windows 관리자 권한(UAC) 설계 전략

Windows 내장 Raw Socket(`SIO_RCVALL`) 및 ETW 실시간 패킷 캡처에는 관리자 권한이 필요하다. 사용성과 권한 요구사항에 따라 두 가지 방식 중 선택한다(기본은 **방식 A 권장**).

### 방식 A: `asInvoker` + 앱 내 권한 상승 재실행 (기본 권장)
- 일반 실행 시 UAC 경고창 없이 즉시 실행되어 **시뮬레이션 모드**로 안전하게 진입한다.
- 사용자가 HUD에서 **"실시간 캡처 모드 전환"**을 요청하고 현재 프로세스가 비관리자(`IsUserAnAdmin() == false`)일 때만, Windows `ShellExecuteW`의 `"runas"` 동사를 사용해 현재 실행 파일(`std::env::current_exe()`)을 관리자 권한으로 재실행하고 기존 인스턴스를 종료한다.

### 방식 B: `requireAdministrator` 매니페스트 임베딩 (실캡처 전용 배포 시)
- 실행 즉시 관리자 권한을 요구해야 하는 전용 빌드에서는 `src-tauri/build.rs`에서 `tauri_build::WindowsAttributes`를 사용해 UAC 매니페스트를 삽입한다:

```rust
let windows = tauri_build::WindowsAttributes::new().app_manifest(
    r#"
<assembly xmlns="urn:schemas-microsoft-com:asm.v1" manifestVersion="1.0">
  <trustInfo xmlns="urn:schemas-microsoft-com:asm.v3">
    <security>
      <requestedPrivileges>
        <requestedExecutionLevel level="requireAdministrator" uiAccess="false" />
      </requestedPrivileges>
    </security>
  </trustInfo>
</assembly>
"#,
);
tauri_build::try_build(tauri_build::Attributes::new().windows_attributes(windows))
    .expect("failed to run tauri-build");
```

## 3. 프로덕션 빌드 및 최적화 절차

1. **타입 및 정적 검사**:
   - 프론트엔드: `pnpm tsc --noEmit` 및 `pnpm build`
   - 백엔드: `cargo test` 및 `cargo clippy --all-targets`
2. **Cargo 릴리스 프로파일 최적화 (`src-tauri/Cargo.toml`)**:
   - 패킷 파싱 속도와 바이너리 크기 균형을 위해 `[profile.release]`에 `lto = "thin"`, `codegen-units = 1`, `strip = true` 적용을 권장한다.
3. **번들 생성**:
   - `pnpm tauri build` 실행.
   - 산출물 위치 확인:
     - 단일 실행 파일: `src-tauri/target/release/network-prism.exe`
     - NSIS 설치본: `src-tauri/target/release/bundle/nsis/*.exe`
     - MSI 설치본: `src-tauri/target/release/bundle/msi/*.msi`

## 4. 배포 전 필수 스모크 테스트 체크리스트

- [ ] **비관리자 실행 검증**: 일반 권한으로 `.exe` 실행 시 패닉 없이 시뮬레이션 모드로 정상 기동되고, 실캡처 시도 시 명확한 권한 안내 UI가 표시되는가?
- [ ] **관리자 실캡처 검증**: 관리자 권한 실행(또는 권한 상승 재실행) 후 실제 웹 브라우저/앱 트래픽이 위성·은하 별·광자 파티클로 실시간 표시되는가?
- [ ] **창 상태 및 고DPI 검증**: Windows 디스플레이 배율(125%/150%/200%)과 창 최소화 → 복원, 리사이즈 시 WebGL 3D 캔버스와 HUD 레이아웃이 깨지거나 컨텍스트 로스트(WebGL Context Lost)가 발생하지 않는가?
- [ ] **종료 및 리소스 정리**: 앱 창을 닫았을 때 백그라운드 캡처 스레드/소켓 핸들이 즉시 해제되고 프로세스가 완전히 종료되는가?
