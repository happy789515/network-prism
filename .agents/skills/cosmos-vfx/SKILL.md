---
name: cosmos-vfx
description: >-
  Three.js (React Three Fiber) 기반 3D 우주 네트워크 씬 구현 및 최적화 가이드.
  태양계+은하 하이브리드 노드 배치, 프로토콜 프리즘 색상 팔레트, GPU 기반 InstancedMesh/셰이더
  패킷 광자 풀, Bloom 포스트프로세싱, 카메라 워프 조작 시 사용한다.
  /cosmos-vfx 슬래시 커맨드로도 호출할 수 있다.
---

# Cosmos VFX — 3D 우주 시각화 및 셰이더 가이드

이 스킬은 **Network Prism**의 `src/scene/` 레이어에서 우주 공간 연출, 노드 좌표 계산, 고성능 패킷 광자 렌더링, 카메라 조작을 구현하고 튜닝할 때 따른다.

## 1. 태양계 + 은하 하이브리드 3D 좌표계 규격

1. **중심 항성 (`My PC`)**:
   - 위치: 원점 `(0, 0, 0)` 고정.
   - 연출: 코어 구체 + 프레넬(Fresnel) 아우라 또는 부드러운 펄스 셰이더를 적용하고, 전체 송수신 대역폭에 따라 코어 광도(`emissiveIntensity`)가 미세하게 맥동한다.
2. **내궤도 위성 (`Inner Orbit` — 로컬 프로세스)**:
   - 반경: `r = 8 ~ 16` 범위의 경사진 궤도면(약 ±12° 기울기 분산).
   - 배치: 활성 프로세스 수에 따라 황금각(`137.5°`) 기반으로 위상을 분산 배치하고, `useFrame`에서 매우 완만한 각속도로 공전시켜 라벨과 메시가 겹치지 않게 한다.
   - 스케일: 최근 트래픽량(`bytesPerSec`)에 로그 스케일을 적용해 위성 크기와 발광 강도를 조절한다.
3. **외계 은하 별 (`Outer Galaxy` — 원격 서버/호스트)**:
   - 반경: `r = 35 ~ 120` 범위의 나선 은하/성운 분포.
   - **결정적(Deterministic) 좌표 배치**: 원격 IP의 `/16` 대역 또는 루트 도메인을 해시 시드로 사용하여 각도와 고도를 계산한다. 같은 원격 서버는 재실행하거나 잠시 사라졌다 다시 나타나도 항상 동일한 우주 좌표에 위치하며, 같은 대역/서비스 서버끼리 인접한 성단을 이룬다.

## 2. 프리즘 프로토콜 컬러 팔레트

HDR Bloom 효과를 선별적으로 살리기 위해 `toneMapped={false}`와 함께 프로토콜별 고유 발광 색상을 사용한다.

| 프로토콜 | 기본 HEX | HDR Emissive 배수 권장 | 시각적 성격 |
| :--- | :--- | :--- | :--- |
| `HTTPS / TLS` | `#00F0FF` (시안) | `x 1.8 ~ 2.4` | 주력 웹·API 암호화 광선 |
| `TCP` | `#3B82F6` (일렉트릭 블루) | `x 1.5 ~ 2.0` | 일반 연결/스트림 광선 |
| `UDP / QUIC` | `#D946EF` (네온 마젠타) | `x 1.8 ~ 2.5` | 고속 스트리밍·게임·HTTP/3 |
| `DNS` | `#FACC15` (골드 옐로우) | `x 2.0 ~ 2.8` | 짧고 선명한 도메인 질의 스파크 |
| `ICMP / 기타` | `#FF4D6D` (코랄 레드) | `x 1.8 ~ 2.5` | 제어 신호·에러·스캔 경보 |

## 3. 고성능 패킷 광자 엔진 (`PacketPhotonPool`)

- **고정 크기 링 버퍼 풀**: `MAX_PHOTONS` (예: `4096` 또는 `8192`) 크기의 `THREE.InstancedMesh` 또는 `THREE.Points`/`ShaderMaterial` 풀을 초기화 시점에 한 번만 할당한다.
- **Zero-GC 원칙**: `useFrame` 안에서 `new THREE.Vector3()`, `new THREE.Matrix4()`, `new THREE.Color()`, 배열 스프레드(`...`) 등 가비지 컬렉션을 유발하는 할당을 절대 하지 않는다. 모듈 스코프의 재사용 임시 변수(`_tmpVec`, `_tmpMat`)만 사용한다.
- **3D 2차 베지어 궤적 (Quadratic Bezier Arc)**:
  - 직선 대신 `[로컬 위성 위치 P0]` → `[중간 제어점 P1 (법선/바깥 방향으로 휘어진 아치)]` → `[외부 별 위치 P2]` 곡선을 따라 비행하게 하여 Inbound와 Outbound 광선이 겹치지 않고 입체적으로 교차하게 만든다.
- **GPU-Driven 방식 권장**:
  - 스폰 시점에만 `InstancedBufferAttribute`에 `aStartPos`, `aCtrlPos`, `aEndPos`, `aStartTime`, `aDuration`, `aColor`, `aScale`을 기록하고(`needsUpdate` 범위 지정), 매 프레임 버텍스 셰이더에서 `t = clamp((uTime - aStartTime) / aDuration, 0.0, 1.0)`로 베지어 위치와 꼬리 페이드를 계산한다.

## 4. 포스트프로세싱 및 노드 수명주기 (TTL)

- **Bloom 설정**: `@react-three/postprocessing`의 `<EffectComposer>`와 `<Bloom mipmapBlur luminanceThreshold={1.0} intensity={0.8} />`를 사용하여, luminance가 1.0을 넘는 발광 요소(항성 코어, 패킷 광자, 활성 위성 링)만 번지게 하고 배경 UI/텍스트 가독성을 해치지 않는다.
- **비활성 노드 감광 (TTL Fade-out)**: 일정 시간(예: 15~30초) 트래픽이 없는 외부 별이나 종료된 위성은 즉시 삭제하지 않고 부드럽게 어두워진 뒤 풀에서 회수한다.

## 5. 카메라 및 인터랙션 & 60fps 검증

- `OrbitControls`에 감쇠(`enableDamping`, `dampingFactor={0.05}`)와 적절한 줌 최소/최대 거리(`minDistance={5}`, `maxDistance={220}`)를 설정한다.
- 사용자가 위성이나 외부 별을 클릭하면 카메라 타깃을 해당 노드로 부드럽게 이동(Lerp/Damp)시키고, 연결된 상대 노드와 통신 링크만 하이라이트하며 나머지는 디밍한다.
- `supernova-stress` 시나리오에서 Chrome DevTools / WebView2 프레임 타임이 16.6ms 이내로 유지되고 `renderer.info.memory`의 지오메트리·텍스처 카운트가 증가하지 않는지 반드시 확인한다.
