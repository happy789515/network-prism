# Network Prism — 프로젝트 아키텍처 및 개발 규칙

## 1. 프로젝트 개요 및 3D 우주 공간 은유 (Spatial Metaphor)

**Network Prism**은 Windows 데스크톱 GUI 환경에서 로컬 PC의 실시간 네트워크 패킷 흐름을 **우주(Cosmos)** 컨셉의 3D 인터랙티브 그래픽으로 시각화하는 애플리케이션이다.

모든 시각적 요소는 **태양계 + 은하 하이브리드 모델**을 따른다:
- **중심 항성 (`My PC` at `(0, 0, 0)`)**: 사용자의 로컬 Windows PC를 나타내는 발광 코어 항성.
- **내궤도 위성 (`Inner Orbit Satellites`)**: 현재 네트워크 통신 중인 로컬 실행 프로세스(`PID` + 실행 파일명, 예: `chrome.exe`, `discord.exe`, `code.exe`).
- **외계 은하 항성 (`Outer Galaxy Stars`)**: 통신 대상 원격 서버 IP / 역방향 도메인(rDNS) / `/16` 네트워크 대역 클러스터.
- **광자/유성 파티클 (`Packet Photons`)**: 로컬 프로세스 위성과 원격 서버 별 사이를 실시간으로 비행하는 Inbound/Outbound 패킷 광선(프로토콜별 프리즘 색상 적용).

---

## 2. 기술 스택 및 도구 표준

- **Desktop & Backend**: `Tauri v2`, `Rust` (Edition 2021+, `tokio`, `serde`, `windows` crate)
- **Frontend**: `React`, `TypeScript` (`strict: true`), `Vite`, `Tailwind CSS`
- **Package Manager**: **`pnpm`** 고정 (Windows에서 패키지 설치/수정 명령 실행 시 샌드박스 제약 사항 준수)
- **3D Rendering**: `Three.js`, `@react-three/fiber` (R3F), `@react-three/drei`, `@react-three/postprocessing`
- **State Management**:
  - **고주파 데이터** (실시간 패킷 스폰, 파티클 위치/궤적, 노드 활성 펄스): React 리렌더링을 유발하지 않는 `MutableRef` / `TypedArray` Ring Buffer를 사용하고 R3F `useFrame` 루프에서 직접 소비한다.
  - **저주파 UI 상태** (캡처 모드, 시뮬레이션 프리셋, 프로토콜/프로세스 필터, 선택된 노드 상세, 초당 요약 지표): `zustand` 스토어를 사용한다.

---

## 3. 표준 디렉터리 구조 (코드 작성 시 준수)

```text
network-prism/
├── GEMINI.md
├── .agents/
│   ├── skills/              # 프로젝트 전용 스킬 (traffic-simulator, cosmos-vfx 등)
│   └── plugins/network-prism-mcp/  # 프로젝트 전용 MCP 번들 (Context7, Chrome DevTools, net-diag)
├── src-tauri/src/
│   ├── capture/             # PacketSource 트레이트 및 Windows 캡처 / Mock 구현체
│   ├── mapper/              # 로컬 Port <-> PID/프로세스명 매핑 및 비동기 rDNS 캐시
│   ├── aggregator/          # 20~33ms 틱 배치 집계기 및 백프레셔 상한 제어
│   ├── commands/            # Tauri IPC 커맨드 (모드 전환, 프리셋 변경, 필터 제어)
│   └── models/              # 직렬화 DTO (PacketTickBatch, NodeMetadata 등)
└── src/
    ├── scene/               # 3D 우주 배경, 중심 항성, 프로세스 위성, 외계 별, 광자 풀
    ├── hud/                 # SF 스타일 오버레이 대시보드, 필터, 노드 인스펙터
    ├── store/               # zustand 스토어 및 IPC RingBuffer 브리지
    └── types/               # Rust DTO와 1:1 대응하는 TypeScript 인터페이스
```

---

## 4. 불변 개발 규칙 (Hard Rules)

### 규칙 1 — 60fps 렌더링 성능 보호 (Zero Per-Packet React/Mesh Allocation)
- 개별 패킷마다 Tauri 이벤트를 `emit`하거나 React `setState`를 호출하는 것을 **절대 금지**한다.
- 개별 패킷마다 React `<mesh>`를 동적 마운트/언마운트하는 것을 **절대 금지**한다.
- 백엔드(`TickAggregator`)는 패킷을 **20~33ms (`30~50Hz`)** 단위의 `PacketTickBatch`로 묶어 `tauri::ipc::Channel`을 통해 스트리밍한다.
- 프론트엔드 3D 씬은 고정 크기 풀 기반 `THREE.InstancedMesh` 또는 GPU 커스텀 `ShaderMaterial`로만 패킷 광자를 렌더링하며, `useFrame` 내부에서 임시 객체(`new THREE.Vector3()`, `new THREE.Color()` 등)를 매 프레임 할당하지 않는다.

### 규칙 2 — `PacketSource` 추상화 및 무설치 기본 동작
- 모든 패킷 입력원은 공통 `PacketSource` 트레이트를 구현하여 수집 계층과 시각화 계층을 완전히 분리한다.
- **무설치 기본 실캡처**: 외부 드라이버(Npcap) 설치를 강제하지 않고 Windows 내장 API(Raw Socket `SIO_RCVALL` / ETW `Microsoft-Windows-TCPIP` + `GetExtendedTcpTable`/`GetExtendedUdpTable` 기반 PID 매핑)를 기본 실캡처 엔진으로 사용한다. 추후 `NpcapSource`를 추가할 수 있도록 트레이트 경계를 유지한다.
- **시뮬레이션 모드 상시 유지**: 관리자 권한이 없거나 네트워크 트래픽이 없는 환경(개발·UI 튜닝·샌드박스 테스트)에서도 즉시 실행 및 검증할 수 있도록 `MockTrafficSource`를 1급 구현체로 유지한다.
- **안전한 권한 폴백**: 실캡처 초기화가 권한 부족(`WSAEACCES` / `ERROR_ACCESS_DENIED`)으로 실패해도 앱이 패닉하거나 크래시하지 않으며, 상태를 `ElevationRequired`로 보고하고 `MockTrafficSource`로 안전 폴백한다.

### 규칙 3 — 프라이버시 및 보안 (Header-Only Inspection)
- 패킷 페이로드 본문(평문 비밀번호, 인증 토큰, 쿠키, HTTP/TLS 애플리케이션 데이터 등)은 절대 파싱·저장·로깅·외부 전송하지 않는다.
- 오직 L3/L4 헤더 메타데이터(송수신 IP, 포트, 프로토콜, 바이트 길이, 송수신 방향, 로컬 `PID`/프로세스명)만 인메모리에서 처리한다.

### 규칙 4 — 단방향 데이터 파이프라인 & IPC 직렬화 규약
- 데이터는 항상 `PacketSource -> ProcessMapper -> TickAggregator -> Tauri Channel -> Frontend RingBuffer & HUD Store`의 단방향으로만 흐른다.
- Rust와 TypeScript 간 모든 IPC DTO 구조체는 `#[serde(rename_all = "camelCase")]`를 적용해 필드명을 1:1로 일치시키며, `src/types/`의 타입 정의와 항상 동기화한다.

### 규칙 5 — 작업 완료 시 Windows 데스크톱 릴리스 빌드 수행
- 기능 구현·버그 수정 및 테스트(`cargo test`, `tsc --noEmit`, 프론트엔드 검증 등)를 모두 통과한 뒤에는, 반드시 `pnpm tauri build`를 실행하여 `src-tauri/target/release/network-prism.exe`를 항상 최신 상태로 갱신한다.
- 실행 중인 `network-prism.exe`가 파일 잠금(Access Denied / Linker 오류)을 유발할 수 있으므로, 빌드 전 실행 여부를 점검하거나 잠금 오류 발생 시 사용자에게 종료 후 재빌드를 안내·처리한다.

---

## 5. MCP 도구 활용 규칙 (MCP Usage Guidelines)

프로젝트 루트 번들(`.agents/plugins/network-prism-mcp/`)에 등록된 MCP 서버는 다음 기준에 따라 적극 활용한다.

- **`network-prism-context7`**: `Tauri v2`(`tauri::ipc::Channel`, Capabilities), Rust `windows` 크레이트 버전별 API, `Three.js` / `@react-three/fiber` / `@react-three/postprocessing` 구현 시 추측에 의존하지 않고 최신 공식 문서와 예제를 먼저 조회한다.
- **`network-prism-chrome-devtools`**: 3D 우주 씬의 WebGL 에러·셰이더 경고 확인, HUD 오버레이 점검, `InstancedMesh` 60fps 프레임 타임 프로파일링 시 활용한다.
- **`network-prism-diag`**:
  - `list_ipv4_interfaces`: Windows Raw Socket(`SIO_RCVALL`) 바인딩 대상 IPv4 인터페이스 및 관리자 권한 상태 점검 시 사용한다.
  - `sample_port_pid_table`: 백엔드 `ProcessMapper`(`GetExtendedTcpTable` / `GetExtendedUdpTable`) 매핑 결과를 OS 실제 포트-PID 상태와 대조 검증할 때 사용한다.
  - `build_packet_fixture`: `capture/` 계층 L3/L4 헤더 파서 단위 테스트용 검증된 IPv4/TCP/UDP/ICMP 원시 헤더 픽스처 생성 시 사용한다.
- **MCP 보안 원칙**: 모든 커스텀 MCP 도구 역시 규칙 3(Header-Only Inspection)을 엄격히 준수하여 패킷 페이로드 본문을 절대 수집하거나 반환하지 않는다.
