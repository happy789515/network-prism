---
name: traffic-simulator
description: >-
  관리자 권한이나 실제 네트워크 부하 없이 시나리오별 가상 패킷 스트림(MockTrafficSource)을
  설계·구현·실행하여 3D 우주 시각화, 시뮬레이션 모드, 60fps 부하 테스트를 수행할 때 사용한다.
  /traffic-simulator 슬래시 커맨드로도 호출할 수 있다.
---

# Traffic Simulator (`MockTrafficSource`) 가이드

이 스킬은 실제 패킷 드라이버나 관리자 권한 없이도 **Network Prism**의 3D 우주 씬과 백엔드 집계 파이프라인을 즉시 검증할 수 있도록 현실적인 가상 트래픽 시나리오를 설계하고 구현하는 절차를 정의한다.

## 1. 아키텍처 원칙

- `MockTrafficSource`는 `src-tauri/src/capture/` 내에서 실캡처 구현체와 동일한 `PacketSource` 트레이트를 구현한다.
- 출력 이벤트(`RawPacketMeta`)의 타임스탬프, 프로토콜, 송수신 방향(`Inbound` / `Outbound`), 바이트 크기, 로컬 `PID`/프로세스명, 원격 IP 포맷은 실캡처 출력과 **100% 동일한 스키마**여야 한다.
- 캡처 루프와 마찬가지로 `tokio::sync::mpsc` 채널과 `CancellationToken`을 사용해 시작/중지/프리셋 전환 시 스레드나 태스크 누수가 없어야 한다.

## 2. 5대 표준 시뮬레이션 프리셋 명세

모든 시뮬레이션 엔진은 아래 5가지 프리셋(`SimulationPreset`)을 기본 제공해야 한다.

| 프리셋 ID | 상황 연출 | 트래픽 특성 및 생성 규칙 |
| :--- | :--- | :--- |
| `idle-orbit` | 평온한 대기 상태 | 백그라운드 OS(`svchost.exe`), 메신저(`discord.exe`) 위주 간헐 트래픽. 초당 5~15 패킷, 소형 Keep-Alive/DNS 패킷 중심. |
| `daily-browsing` | 일상 웹서핑·업무 | `chrome.exe`, `discord.exe`, `code.exe`, `steam.exe` 등 4~6개 위성과 15~30개 원격 별 사이에서 HTTPS(443)/QUIC/DNS 버스트 트래픽 발생. |
| `warp-download` | 대용량 고속 다운로드 | 소수 CDN 원격 별(1~3개)에서 특정 로컬 위성(예: `steam.exe` 또는 `chrome.exe`)으로 집중되는 고밀도 MTU급(`1400~1500B`) 인바운드 광선 스트림 + 주기적 소형 TCP ACK(`40~64B`) 아웃바운드 응답. |
| `radar-sweep` | 포트 스캔·다중 연결 탐지 | 특정 원격 별이 로컬 PC 또는 다수 포트를 향해 짧은 주기로 방사형 단발 패킷(`SYN` / `ICMP` / 소형 `UDP`)을 순차 발사하는 이상 징후 연출. |
| `supernova-stress` | 60fps 한계 스트레스 테스트 | 원격 별 200개 이상, 초당 10,000+ 패킷을 생성하여 `TickAggregator`의 틱당 스폰 상한(cap) 병합 로직과 프론트엔드 `InstancedMesh` 60fps 유지 여부를 검증. |

## 3. 가상 데이터 리얼리즘 규칙

1. **대역 클러스터링**: 무작위 난수 IP 대신 현실적인 가상 공인 IP 풀을 서비스/대역(`/16`) 단위로 묶어 생성한다(예: CDN 대역, 클라우드 대역, DNS `1.1.1.1`/`8.8.8.8`, 게임 서버 대역 등). 그래야 은하 나선팔 클러스터 시각화가 자연스럽게 검증된다.
2. **양방향 패킷 비율 반영**: Outbound 요청 후 짧은 지연(10~80ms)을 두고 대응 Inbound 응답이 돌아오며, 대량 전송 시 데이터 패킷 여러 개당 ACK 소형 패킷(40~64B)이 섞여 나가도록 구성한다.
3. **런타임 즉시 전환**: 프론트엔드 HUD에서 프리셋을 변경하면 앱 재시작 없이 `set_simulation_preset` Tauri 커맨드로 즉시 트래픽 패턴이 전환되어야 한다.

## 4. 구현 및 검증 체크리스트

- [ ] `MockTrafficSource`가 `PacketSource` 트레이트를 구현하고 `#[serde(rename_all = "camelCase")]` DTO로 직렬화되는가?
- [ ] `cargo test`로 각 프리셋별 패킷 생성률, 바이트 크기 범위, 중지(`CancellationToken`) 정상 종료 단위 테스트가 통과하는가?
- [ ] `supernova-stress` 프리셋을 30초 이상 실행했을 때 백엔드 메모리 증가 없이 일정하게 유지되고, 프론트엔드 3D 씬이 목표 FPS(60fps 근접)를 방어하는가?
