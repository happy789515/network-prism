---
name: packet-pipeline
description: >-
  Windows Rust 백엔드 패킷 수집 파이프라인 구축 및 디버깅 가이드.
  드라이버 무설치 Raw Socket(SIO_RCVALL)/ETW 캡처, GetExtendedTcpTable 기반 포트-PID/프로세스 매핑,
  비동기 rDNS 캐싱, 20~33ms 틱 배치 집계, Npcap 선택 확장 구현 시 사용한다.
  /packet-pipeline 슬래시 커맨드로도 호출할 수 있다.
---

# Packet Pipeline — Windows Rust 수집·매핑·집계 가이드

이 스킬은 `src-tauri/src/` 내부의 실시간 네트워크 수집 백엔드를 구현하거나 수정할 때 따른다.

## 1. 파이프라인 레이어 구조

```text
PacketSource (RawSocket / ETW / Npcap / Mock)
   └─▶ ProcessMapper (Port <-> PID / ProcessName 인메모리 캐시)
          └─▶ HostResolver (비동기 rDNS + LRU 캐시)
                 └─▶ TickAggregator (25ms 배치 + 틱당 파티클 상한 제어)
                        └─▶ Tauri IPC Channel (PacketTickBatch)
```

## 2. 무설치 Windows 기본 캡처 (`capture/`)

1. **`PacketSource` 트레이트 경계 유지**:
   - 모든 수집기는 공통 트레이트 인터페이스를 통해 `RawPacketMeta`(타임스탬프, 프로토콜, src/dst IP 및 포트, 바이트 길이, 방향)를 송출한다.
   - 추후 정밀 L2~L4 캡처를 위해 `NpcapSource`를 플러그인 형태로 추가할 수 있어야 한다.
2. **Windows Raw Socket (`AF_INET`, `SOCK_RAW`, `WSAIoctl(SIO_RCVALL)`) 주의사항**:
   - 로컬 PC에서 실제 외부 통신이 이루어지는 활성 IPv4 인터페이스 주소를 바인딩한다(`127.0.0.1`만 바인딩하면 외부 트래픽이 잡히지 않는다).
   - 수신 버퍼는 최소 IPv4 헤더(20B) 및 TCP(20B)/UDP(8B) 길이를 슬라이스 `.get()`으로 안전하게 검증해 잘못된 패킷에서도 **절대 패닉하지 않도록** 파싱한다.
   - **페이로드 절대 금지**: L3/L4 헤더 길이 이후의 애플리케이션 페이로드 바이트는 읽거나 복사하지 않고 즉시 폐기한다.
3. **ETW (`Microsoft-Windows-TCPIP`) 보완 전략**:
   - Windows Defender 방화벽 환경에서는 Raw Socket에서 일부 인바운드 패킷이 누락될 수 있으므로, 필요 시 `Microsoft-Windows-TCPIP` ETW 프로바이더를 병행/대체 소스로 연결해 송수신 이벤트와 PID를 직접 보강한다.

## 3. 고성능 `포트 ↔ PID/프로세스명` 매핑 (`mapper/`)

- **패킷마다 Win32 API 호출 금지**: 패킷 수신 스레드에서 매번 `GetExtendedTcpTable`을 호출하면 CPU 부하가 급증한다.
- **2단계 캐시 구조**:
  1. 인메모리 동시성 맵(`(Protocol, local_port) -> ProcessInfo { pid, name }`)에서 O(1) 조회.
  2. 캐시 미스(새로운 로컬 포트)가 발생했을 때만 스로틀링(최소 갱신 간격 `250ms` 이상)을 걸어 `GetExtendedTcpTable` / `GetExtendedUdpTable` 스냅샷을 일괄 갱신한다.
- **프로세스 이름 조회 캐싱**: `PID -> exe_name` 매핑 역시 `OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION)` + `QueryFullProcessImageNameW` 결과를 캐싱하고, 종료된 PID는 TTL 만료 시 정리한다.

## 4. 비동기 호스트/도메인 역추적 (`HostResolver`)

- 캡처/집계 경로에서 동기식 DNS 조회(`lookup_addr`)를 **절대 실행하지 않는다**.
- 처음 등장한 원격 IP는 별도 비동기 워커 큐(`mpsc`)로 넘기고, 인메모리 LRU 캐시(예: 2,048 엔트리, TTL 기반)에 역방향 도메인(rDNS) 결과를 저장한다.
- 도메인 해석이 완료되면 다음 `PacketTickBatch`의 `resolvedHosts` 패치 필드에 실어 프론트엔드 별 라벨만 갱신한다.

## 5. 틱 배치 집계 및 백프레셔 제어 (`aggregator/`)

- 집계 주기는 **20~33ms (`25ms / 40Hz` 권장)** 로 설정해 `PacketTickBatch`를 생성한다.
- **정확한 통계 + 시각적 상한(Cap) 분리**:
  - 초당 패킷 수(`pps`), 대역폭(`bps`), 노드별 누적 바이트 통계는 100% 정확히 합산한다.
  - 반면 3D 광자 스폰 목록(`photons`)은 틱당 최대 개수 상한(예: `250`개/틱)을 둔다. 트래픽 폭주 시 동일 `(process, remote_ip, protocol, direction)` 플로우를 하나로 병합하고 `weight`/`packetCount` 필드를 올려 광자의 크기·밝기로 표현함으로써 IPC 포화와 프레임 드랍을 막는다.

## 6. 비관리자 실행 및 에러 복구

- 관리자 권한 부족(`WSAEACCES` / `ERROR_ACCESS_DENIED`) 발생 시 에러를 삼키거나 패닉하지 말고, 프론트엔드에 `CaptureStatus::ElevationRequired` 상태를 알린 뒤 자동으로 `MockTrafficSource`로 폴백하여 사용자가 즉시 화면을 볼 수 있게 한다.
