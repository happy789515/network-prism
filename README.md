# Network Prism

> **Windows 로컬 네트워크 패킷 흐름을 3D 우주(Cosmos)로 시각화하는 실시간 텔레메트리 데스크톱 앱**

[![Tauri v2](https://img.shields.io/badge/Tauri-v2-FFC131?logo=tauri&logoColor=white)](https://v2.tauri.app/)
[![React 18](https://img.shields.io/badge/React-18-61DAFB?logo=react&logoColor=black)](https://react.dev/)
[![Three.js](https://img.shields.io/badge/Three.js-R3F-000000?logo=threedotjs&logoColor=white)](https://docs.pmnd.rs/react-three-fiber)
[![Rust](https://img.shields.io/badge/Rust-2021-DEA584?logo=rust&logoColor=black)](https://www.rust-lang.org/)
[![Platform](https://img.shields.io/badge/Platform-Windows-0078D6?logo=windows&logoColor=white)](#)

---

## Live Simulation Mode (GitHub에서 바로 보기)

GitHub README 페이지에서는 보안 정책상 WebGL/JavaScript를 직접 실행할 수 없으므로, **미리보기 스크린샷**과 **GitHub Pages 인터랙티브 웹 데모**를 함께 제공합니다.

- **인터랙티브 3D 웹 데모**: [https://happy789515.github.io/network-prism/](https://happy789515.github.io/network-prism/)
  > [.github/workflows/deploy-pages.yml](.github/workflows/deploy-pages.yml) 워크플로우가 `main` 브랜치 푸시 시 시뮬레이션 모드 웹 앱을 GitHub Pages에 자동 배포합니다. (브라우저 환경에서는 `BrowserMockTrafficEngine`이 자동으로 동작하여 별도 백엔드 없이 3D 우주 씬과 5가지 프리셋을 체험할 수 있습니다.)

![Network Prism Simulation Mode Preview](docs/simulation-preview.png)

---

## 3D 우주 공간 은유 (Spatial Metaphor)

Network Prism은 **태양계 + 은하 하이브리드 모델**로 로컬 PC와 인터넷 간의 통신을 표현합니다.

| 우주 요소 | 네트워크 매핑 | 시각적 특징 |
| :--- | :--- | :--- |
| **중심 항성 (`MY PC`)** | 로컬 Windows PC `(0, 0, 0)` | 트래픽 부하에 따라 발광하는 코어 항성 |
| **내궤도 위성** | 로컬 실행 프로세스 (`PID` + 실행 파일명) | `chrome.exe`, `discord.exe`, `code.exe` 등 궤도 공전 노드 + 그라데이션 궤적 호 |
| **외계 원격 항성 / 블랙홀** | 원격 서버 IP / rDNS 도메인 / `/16` 서브넷 | 서브넷 대역별 외곽 은하 클러스터 배치 (차단 시 가르강튀아 블랙홀로 중력 붕괴) |
| **광자 파티클** | Inbound / Outbound 패킷 스트림 | 프로토콜별 프리즘 색상으로 휘어지는 3D 2차 베지어 별똥별 리본 꼬리와 HDR 스타버스트 헤드가 위성↔항성 간 비행 (차단된 IP는 블랙홀로 중력 흡수) |

---

## 주요 인터랙션 & 시각화 기능

1. **별똥별 패킷 광자 트레일 (`PacketPhotonPool`)**
   - 14세그먼트 3D 2차 베지어 리본 꼬리와 카메라 정렬 HDR 스타버스트 헤드를 단일 `InstancedBufferGeometry` 드로우 콜(`MAX_PHOTONS = 4096`)로 렌더링합니다.
   - `supernova-stress` 같은 고밀도 버스트 구간에서도 밀도 감쇠와 프레임 스폰 예산을 적용해 화이트아웃 없이 Zero-GC 60fps를 유지합니다.
2. **행성 충돌 프로세스 종료 (`Planet Collision Kill`)**
   - 프로세스 위성을 선택한 뒤 노드 인스펙터의 2단계 확인(**`행성 충돌로 종료`** → **`충돌 확인 — 행성 발사!`**)을 실행하면 용암 킬러 행성이 궤도로 돌진·충돌·파괴(HDR 섬광, 2중 충격파 링, 64개 냉각 파편, 감쇠 카메라 셰이크)합니다.
   - **Live 모드**: Windows `TerminateProcess`로 실제 프로세스를 종료하며, PID `0`/`4` 및 앱 자기 자신 보호 가드와 관리자 권한 안내를 제공합니다.
   - **Simulation 모드**: 가상 위성만 안전하게 소멸시키며, 하단 **`소멸된 위성 복구`** 버튼 또는 프리셋 전환으로 즉시 복구할 수 있습니다.
3. **원격 항성 IP 차단 & 가르강튀아 블랙홀 (`BlackHoleField` + Windows Firewall)**
   - 외계 원격 항성을 선택한 뒤 노드 인스펙터의 2단계 확인(**`블랙홀로 IP 차단`** → **`차단 확인 — 블랙홀 생성!`**)을 실행하면 항성이 중력 붕괴하며 **인터스텔라(가르강튀아) 스타일 블랙홀**(사건의 지평선, 케플러 강착원반, 중력 렌즈 헤일로)이 형성되고, 해당 IP로 향하는 패킷이 휘어져 사건의 지평선으로 흡수됩니다.
   - **Live 모드**: Windows Defender 방화벽 인/아웃바운드 차단 규칙(`NetworkPrism_Block_*`)을 숨김 프로세스로 등록하며, 모드·프리셋 전환 및 앱 종료(또는 비정상 종료 후 재시작) 시 잔여 방화벽 규칙을 자동 원복합니다.
   - **Simulation 모드**: 실제 방화벽을 변경하지 않고 가상 블랙홀을 생성해 차단 대상 IP로의 아웃바운드 패킷이 흡수되는 연출과 실시간 흡수 패킷 카운터를 체험할 수 있습니다.
   - **보호/경고 IP 안전장치 & 화이트홀 복원 해제**: `0.0.0.0/8`, 루프백(`127.0.0.0/8`), 링크 로컬(`169.254.0.0/16`), 멀티캐스트(`224.0.0.0/4`), 브로드캐스트, 현재 바인딩 로컬 IP는 **보호 IP**로 차단이 금지되며, 사설망(RFC1918)과 공용 DNS(`1.1.1.1`, `8.8.8.8` 등)는 **주의 경고**를 표시합니다. 좌측 **`활성 블랙홀 (차단됨)`** 목록, 인스펙터 **`블랙홀 소멸 (차단 해제)`**, 하단 **`전체 블랙홀 해제`** 버튼으로 화이트홀 복원 펄스와 함께 즉시 해제할 수 있습니다.
4. **클린 위성 궤도선 & 그라데이션 궤적 호 (`ProcessSatellites`)**
   - 50개 이상의 프로세스가 동시에 공전해도 시야가 겹치지 않도록 황도면에 **공통 동심원 기준 궤도 3개(`r = 8, 12, 16`)**만 은은하게 배치하고, 모든 활성 위성 뒤에 각 위성의 경사 궤도를 따르는 **짧은 그라데이션 궤적 호**를 단일 `InstancedMesh` 풀로 렌더링합니다.
   - **선택·호버·즐겨찾기**된 위성만 개별 360° 경사 궤도선(시안/골드)으로 강조합니다.
5. **위성 & 원격 항성 즐겨찾기 (`FavoritesBar` + `localStorage`)**
   - 자주 모니터링하는 프로세스 위성과 원격 항성을 별표(`★`)로 즐겨찾기하면 `localStorage`에 영구 저장됩니다.
   - 즐겨찾기 항목은 **화면 상단 고정 퀵 바(`FavoritesBar`)**와 **좌측 필터 패널 최상단 `즐겨찾기` 섹션**에 핀 고정되어 원클릭 워프를 지원하며, 3D 우주 씬에서도 **골드 `★` 라벨과 황금빛 헤일로**로 강조 표시됩니다.
6. **우주 타임머신 리플레이 (`Cosmic DVR`)**
   - 최근 **120초(최대 5,120틱)** 패킷·위성·원격 항성 스냅샷을 키프레임 + 델타 기반 순환 버퍼(`dvrBuffer`)에 상시 기록하여, 하단 SVG 스파크라인 타임라인(`TimelineScrubberBar`)에서 과거 시점을 즉시 스크러빙·일시정지·배속 재생(`0.25x` / `0.5x` / `1x` / `2x`)할 수 있습니다.
   - **시공간 연출 & 북마크**: 리플레이/타임프리즈 중에는 비행 중인 별똥별 광자가 허공에 정지하며, 중심 항성 주위에 **홀로그램 크로노 링(Holographic Chrono-Ring)**과 화면 테두리 **Temporal Visor**가 활성화됩니다. 트래픽 급증 구간은 **자동 버스트 피크 마커**로 표시되며, 최대 8개의 **수동 북마크(`B`)**를 추가해 원클릭으로 점프할 수 있습니다.
   - **단축키 & 리플레이 안전 가드**: `Space`(일시정지/재생), `←`/`→`(±5초, `Shift` 시 ±1초), `[`/`]`(배속 조절), `B`(북마크), `L`(실시간 `LIVE` 복귀)을 지원하며, 리플레이 중에는 과거 시점의 PID 재사용·오차단을 막기 위해 프로세스 종료·방화벽 차단 버튼이 읽기 전용 가드(**`LIVE로 복귀하여 대응`**)로 전환됩니다.
7. **멀티 은하 원격 호스트 관제 & 양자 웜홀 브릿지 (`HostHub` + `WarpConduit`)**
   - Windows/Linux 원격 서버에 경량 에이전트(`prism-agent`)를 **SSH 터널** 또는 **Direct WebSocket**으로 연결해, 로컬 PC와 원격 호스트들을 독립된 은하로 배치하고 **Universe View / Galaxy View**를 자유롭게 전환하며 모니터링할 수 있습니다.
   - **제어 패킷 분리 & 양자 웜홀 브릿지(`WarpConduit`)**: `network-prism.exe` / `prism-agent` 및 관리형 SSH 터널의 제어용 패킷은 일반 데이터 광자 풀에서 자동 제외하고, 실제 연결 상태(`HostConnectionHealth`)를 기반으로 내 PC와 연결된 은하 중심을 잇는 **시점 적응형 셰이더 웜홀 브릿지**(연결됨·연결 중·데모·오류 상태 및 `Direct`/`SSH Tunnel` 색상 구분, Galaxy View 줌인 시 자동 페이드)로 시각화합니다.
   - **원격 호스트 관리**: `Manage Galaxies` 모달 및 **노드 인스펙터**에서 상태에 따른 **연결 해제 / 재연결**, **수정**, **삭제(안전 확인 팝업 포함)**를 즉시 실행할 수 있습니다.
8. **원격 호스트 파일 탐색 & 양자 워프 파일 전송 (`FileTransferDrawer` + `FileTransferVfx` + `prism-agent` / `russh-sftp`)**
   - **원격 파일 탐색기**: 브레드크럼, 경로 직접 입력, 상위/홈 이동, 새 폴더 생성, 검색·정렬·다중 선택, 로컬 파일 다중 업로드 및 OS 드래그 앤 드롭 업로드를 지원합니다. 단일/일괄 다운로드 시 매번 저장 위치를 확인하며, 초기 기본 경로(`Downloads\NetworkPrism\<호스트>`)에서 다른 폴더를 선택하면 해당 폴더를 새 기본 경로로 자동 영속 저장합니다. 충돌 정책(`자동 이름 변경` / `덮어쓰기`), 취소·재시도 및 완료 토스트(`로컬 폴더 열기`)를 제공합니다.
   - **전송 백엔드 & 폴백**: `prism-agent` 128 KiB 바이너리 청크 스트리밍(`NPFT` 프레임, 흐름 제어, SHA-256 무결성 검증, `.part` 임시파일 원자적 저장, `--file-root` / `--disable-file-transfer` 보안 플래그)을 지원하며, 에이전트 미지원 SSH 호스트는 **`russh-sftp` 자동 폴백**으로 동작합니다. 오프라인 체험을 위한 **Demo Galaxies 가상 파일시스템**도 포함합니다.
   - **3D 양자 워프 VFX (60fps Zero-GC)**: 업로드(시안→에메랄드) / 다운로드(골드→마젠타) 방향에 연동되는 `WarpConduit` 도관 강화, 다면체 에너지 카고 광자 편대(`FileTransferVfx`), 수신 항성 오비탈 진행률 링(`CoreStar`), 100% 완료 HDR 충격파 링·코로나 플래시(실패/취소 시 코랄 레드 펄스), 하단 플로팅 미니 진행 도크(`TransferQueueDock`, 원클릭 **`UNIVERSE 뷰에서 워프 보기`**)를 제공합니다.
9. **3D 천체 인터랙션 보강 — 홀로그램 호버 레티클 & 확장 히트박스 (`HoverTargetReticle`)**
   - 클릭 가능한 중심 항성(`CoreStar`), 내궤도 프로세스 위성(`ProcessSatellites`), 외계 원격 항성(`OuterGalaxyStars`), 블랙홀(`BlackHoleField`)에 투명 전용 확장 히트 콜라이더(실제 크기 대비 2.5~3.2배 및 최소 클릭 반경 보장)를 적용해 작은 공전 위성과 원거리 항성도 쉽게 클릭할 수 있습니다.
   - 호버 시 포인터 커서 전환, 대상 확대 펄스, 60fps 궤도 실시간 추적 **3D HDR 홀로그램 타겟팅 레티클 + 적도 헤일로**, 단일 공용 호버 배지(`클릭하여 상세 보기`)로 클릭 가능 여부를 직관적으로 안내합니다.
10. **자유 이동·리사이즈 HUD 패널 & 통합 설정 모달 (`useDraggablePanel` + `SettingsModal`)**
    - **`프리즘 필터 & 워프`**(`X` 닫기 및 상단 `필터` 토글 지원)와 **`파일 탐색 & 전송`** 패널을 헤더 드래그 앤 드롭으로 이동할 수 있으며, 도킹/플로팅 상태에서 다방향 리사이즈(최소/최대 크기·뷰포트 클램핑·`localStorage` 위치/크기 영속 저장·더블클릭 초기화)를 지원합니다.
    - **통합 설정 모달(`SettingsModal`)**: 시각화·성능(Bloom ON/OFF·강도, 최대 DPR, 포커스 해제 시 60fps 유지/절전 모드, 3D 파일 전송 VFX ON/OFF), 파일 전송(기본 다운로드 폴더 확인·변경·복원, 기본 충돌 정책, 전송 시작 시 자동 `UNIVERSE` 뷰 전환), HUD·레이아웃(시네마틱 자동 숨김 ON/OFF·대기 시간, 패널 위치·크기 초기화, 전체 초기화)을 실시간으로 제어할 수 있습니다.

---

## 프로토콜 프리즘 스펙트럼

| 프로토콜 | 프리즘 색상 | HEX |
| :--- | :--- | :--- |
| **HTTPS** | Cyan Neon | `#00F0FF` |
| **TCP** | Electric Blue | `#3B82F6` |
| **UDP** | Magenta | `#D946EF` |
| **DNS** | Solar Gold | `#FACC15` |
| **ICMP** | Crimson Rose | `#FF4D6D` |

---

## 시뮬레이션 모드 프리셋

관리자 권한이나 실제 네트워크 부하 없이도 3D 우주 시각화와 60fps 성능을 즉시 검증할 수 있습니다.

| 프리셋 | 설명 |
| :--- | :--- |
| **Idle Orbit** | 백그라운드 DNS · Keep-Alive 위주의 저부하 대기 궤도 |
| **Daily Browsing** | 브라우저 · 메신저 · 개발 도구가 균형 있게 통신하는 일상 트래픽 |
| **Warp Download** | CDN · 업데이터에서 대규모 인바운드 광자가 쏟아지는 고속 수신 |
| **Radar Sweep** | 다수의 외계 별과 DNS/ICMP/TCP 탐색 빔이 순차적으로 방사되는 스캔 |
| **Supernova Stress** | 최대 광자 풀과 다수 프로세스 위성으로 60fps 렌더링 한계 검증 |

---

## 핵심 아키텍처 & 설계 원칙

```mermaid
flowchart LR
    A["PacketSource<br/>(Raw Socket SIO_RCVALL / Mock)"] --> B["ProcessMapper<br/>(GetExtendedTcpTable + rDNS)"]
    B --> C["TickAggregator<br/>(20~33ms Batch)"]
    C --> D["Tauri IPC Channel<br/>(PacketTickBatch)"]
    D --> E["Frontend RingBuffer & Zustand"]
    E --> F["Three.js InstancedMesh / Shader<br/>(Zero-GC 60fps)"]
```

- **무설치 기본 실캡처 & 안전 폴백**: Npcap 같은 외부 드라이버 설치 없이 Windows 내장 Raw Socket(`SIO_RCVALL`) 및 `GetExtendedTcpTable`/`GetExtendedUdpTable`을 사용합니다. 관리자 권한이 없으면 크래시 대신 `elevation-required` 상태를 알리고 시뮬레이션 모드로 자동 폴백합니다.
- **60fps 보호 (Zero-GC)**: 패킷 단위로 React 상태를 갱신하거나 `<mesh>`를 생성하지 않습니다. 백엔드가 20~33ms 단위로 배치(`PacketTickBatch`)를 전송하고, 프론트엔드는 고정 크기 `InstancedMesh` 풀과 `useFrame` 내 사전 할당 버퍼로만 렌더링합니다.
- **Windows 포커스 해제 60fps 유지 & 최소화 절전 분리**: WebView2 백그라운드·오클루전 스로틀링(`CalculateNativeWinOcclusion`, `UseEcoQoSForBackgroundProcess`) 및 Windows 11 EcoQoS 옵트아웃으로 포커스가 해제되어도 창이 보이는 동안 60fps 렌더링과 40Hz 틱 스트리밍을 유지하고, 작업 표시줄로 완전 최소화할 때만 `frameloop="never"`로 전환해 GPU 낭비를 방지합니다.
- **프라이버시 보호 (Header-Only Inspection)**: 패킷 페이로드 본문(쿠키, 토큰, HTTP/TLS 데이터 등)은 파싱·저장·로깅하지 않으며 L3/L4 헤더 메타데이터만 인메모리에서 처리합니다.

---

## 기술 스택

- **Desktop / Backend**: `Tauri v2`, `tauri-plugin-dialog`, `Rust` (Edition 2021), `tokio`, `russh`, `russh-sftp`, `sha2`, `serde`, `dashmap`, `parking_lot`, `windows` crate (`0.58`)
- **Frontend / 3D**: `React 18`, `TypeScript` (`strict`), `Vite 6`, `Tailwind CSS`, `Three.js`, `@react-three/fiber`, `@react-three/drei`, `@react-three/postprocessing`, `zustand`
- **Package Manager**: `pnpm`

---

## 로컬 실행 및 빌드

### 사전 요구 사항
- **Node.js** 20+ & **pnpm**
- **Rust** toolchain (`rustup`, Windows MSVC 빌드 도구 — 데스크톱 앱 실행 시 필요)

### 1. 의존성 설치
```bash
pnpm install
```

### 2. 브라우저 시뮬레이션 모드 실행 (Rust 빌드 불필요)
```bash
pnpm dev
```
> 실행 후 `http://localhost:1420` 에서 시뮬레이션 모드를 바로 확인할 수 있습니다.

### 3. Windows 데스크톱 앱 실행 (Tauri + Rust)
```bash
pnpm tauri dev
```
> 실시간 패킷 캡처(`실시간 캡처(Windows)`)를 사용하려면 관리자 권한으로 실행하거나 앱 내 권한 재실행 버튼을 사용하세요.

### 4. 프로덕션 빌드
```bash
# 프론트엔드(웹 시뮬레이션) 빌드
pnpm build

# Windows 데스크톱 설치 파일(.exe / NSIS / MSI) 빌드
pnpm tauri build
```

---

## 디렉터리 구조

```text
network-prism/
├── .github/workflows/
│   └── deploy-pages.yml      # GitHub Pages 시뮬레이션 모드 자동 배포
├── docs/
│   └── simulation-preview.png
├── src-tauri/
│   ├── crates/
│   │   ├── prism-core/       # 공통 패킷 캡처·매핑·집계·방화벽·프로토콜·파일 전송 샌드박스 코어
│   │   └── prism-agent/      # 원격 Linux/Windows 호스트용 경량 WebSocket 에이전트
│   └── src/
│       ├── capture/          # PacketSource 트레이트, Raw Socket / Mock 구현
│       ├── mapper/           # Port <-> PID 매핑 및 비동기 rDNS 캐시
│       ├── aggregator/       # 틱 배치 집계기 (백프레셔 제어, 제어 PID 필터링, 블랙홀 흡수)
│       ├── firewall/         # Windows Defender 방화벽 IP 차단/자동 원복 및 보호 IP 검증
│       ├── hub/              # 멀티 은하 원격 호스트 연결·SSH 터널·원격 에이전트 배포 허브
│       ├── transfer/         # prism-agent 청크 전송, russh-sftp 폴백, 데모 가상 FS, 다운로드 기본 폴더 영속화
│       ├── commands/         # Tauri IPC 커맨드
│       └── models/           # IPC DTO 정의
└── src/
    ├── scene/                # 3D 우주 배경, 항성(크로노/진행 링), 위성(클린 궤도), 별똥별 광자 풀, 양자 웜홀 브릿지(WarpConduit), 파일 전송 카고 VFX(FileTransferVfx), 호버 타겟팅 레티클(HoverTargetReticle), 행성 충돌·가르강튀아 블랙홀 VFX
    ├── hud/                  # SF 텔레메트리 HUD, 파일 탐색기 드로어(FileTransferDrawer), 전송 큐 도크(TransferQueueDock), 설정 모달(SettingsModal), 드래그/리사이즈 훅(useDraggablePanel), 은하 스위처·호스트 관리 모달, 즐겨찾기 바, 타임머신 스크러버, 필터, 노드 인스펙터
    ├── store/                # Zustand 스토어(usePrismStore, useFileTransferStore, useSettingsStore), BrowserMockTrafficEngine, RingBuffer, DVR 120s 순환 버퍼(dvrBuffer)
    └── types/                # TypeScript DTO (network, dvr, fileTransfer)
```
