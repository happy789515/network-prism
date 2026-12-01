# Network Prism MCP Suite

Network Prism(`Tauri v2 + Rust + React + Three.js`) 개발을 지원하는 프로젝트 전용 MCP 번들입니다.

## 포함된 MCP 서버

1. **`network-prism-context7`** (`@upstash/context7-mcp`)
   - `Tauri v2`, Rust `windows` 크레이트, `Three.js` / `@react-three/fiber` / `@react-three/postprocessing`의 최신 공식 문서 및 코드 예제를 조회합니다.
2. **`network-prism-chrome-devtools`** (`chrome-devtools-mcp`)
   - 3D 우주 씬 WebGL 에러·셰이더 경고 확인, HUD 렌더링 점검, `InstancedMesh` 60fps 프레임 타임 프로파일링을 지원합니다.
3. **`network-prism-diag`** (`scripts/net_diag_mcp.py`)
   - 외부 패키지 설치 없이 Python 3.12 표준 라이브러리만으로 동작하는 Windows 로컬 네트워크 진단 Stdio MCP 서버입니다.
   - 제공 도구:
     - `list_ipv4_interfaces`: 활성 IPv4 어댑터 목록, 권장 Raw Socket 바인딩 IP 및 관리자 권한(`isAdmin`) 상태 조회
     - `sample_port_pid_table`: 현재 로컬 `TCP/UDP 포트 ↔ PID/프로세스명` 매핑 샘플 조회 (페이로드 미수집)
     - `build_packet_fixture`: 백엔드 `capture/` 헤더 파서 단위 테스트용 IPv4 + TCP/UDP/ICMP 원시 헤더(Hex) 픽스처 생성
