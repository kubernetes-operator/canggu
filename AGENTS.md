# canggu — 에이전트 규칙

공통 규칙은 `/ai/AGENTS.md`(= `/ai/CLAUDE.md`)를 따른다. 이 파일에는 이 프로젝트에만 해당하는 내용만 적는다.

- 소유/프로필: company / k8s-app (별칭 canggu-auto)
- 목적: 멀티클러스터 이상 탐지·조치 자동화. 각 클러스터의 agent가 텔레메트리를 보내고 중앙 hub가 분석·제안·(승인 또는 자동) 조치한다.
- 상세 문서: [architecture](docs/architecture.md) · [operations](docs/operations.md) · [rbac-model](docs/rbac-model.md) · [remediation-rules](docs/remediation-rules.md)

## 불변조건
- 자동조정은 언제든 멈출 수 있어야 한다: 클러스터/네임스페이스별 OBSERVE↔ACTIVE(유효 모드 = min(cluster, ns)), 전역 freeze kill-switch, ACTIVE 자동 복귀(`CANGGU_MODE_ACTIVE_MAX_SECONDS`).
- 공용 `admin`으로 ACTIVE 전환은 거부한다(`CANGGU_MODE_ACTIVE_REQUIRE_PERSONAL=true` 기본). 모든 모드 변경·조치는 감사 원장에 남긴다.
- 리소스 변경은 적용 전 dry-run admission과 `expected_resource_version` 검증을 거친다. 쿨다운·`max_actions_per_window`·hysteresis·플래핑 브레이커로 blast radius를 억제한다. 메트릭이 stale·부재면 자동 조치하지 않는다(fail-safe).
- 자동 적용 제외: GitOps(ArgoCD·Flux) 관리 리소스, StatefulSet(수동만), DaemonSet(진단 전용). 이 제외를 약화하지 않는다.
- agent SA는 최소 verb, read/mutate SA 분리. 적용 직전에 mode와 scope를 다시 검증한다.
- 웹 RBAC: admin/viewer × cluster/namespace 범위. 자기 자신·마지막 admin 삭제/강등은 막는다.
- 최초 로그인: Hub가 클러스터 관리 API와 실시간 WebSocket을 함께 막는다. 변경 후 새 세션에서만 상세 패널이 열린다. 이 변경은 Hub 이미지에 포함하고 Agent는 그대로 둔다.
- 공통 UI·`hub/app/core/page_policy.py`는 web-standard 생성물이다. 직접 고치지 않는다.

## 작업 범위와 금지
- **실제 도메인을 저장소에 커밋하지 않는다.** 저장소 기본값은 `canggu.cloud.local`, 실제 도메인은 클러스터의 Argo CD Application patches에만 둔다. mock 데이터는 예약 도메인(`demo.example.com`)만 쓴다.
- `canggu-secrets`(agentToken·jwtSecret·adminPassword)는 git 밖에서 사용자가 1회 부트스트랩한다. 에이전트는 생성·조회하지 않는다.
- **`canggu-platform` 브랜치는 Argo CD 배포 원본이다**(`deploy/argocd/application.yaml` targetRevision, prune+selfHeal 자동 동기화). 이 브랜치로의 push·병합은 곧 랩 배포이므로 건별 승인을 받는다. `deploy/k8s/kustomization.yaml`의 `images.newTag` 변경도 같다.
- 클러스터 리소스를 직접 `kubectl apply`/이미지 수정하지 않는다(selfHeal로 되돌려진다). 변경은 git을 통해서만 한다.
- 버전 규칙: 배포 태그 = 이미지 태그 = 표시 버전(hub `/healthz`의 version·revision). Makefile이 `--build-arg VERSION/REVISION`을 넣는다.
  - 예외: web-standard `release-web.py`가 만든 커밋 해시 태그(예: `ws-login-…`)는 다음 정식 릴리스에서 semver로 복귀.

## 구조와 명령
- 검증: `make test` (hub·agent pytest)
- 배포: 현재 Kustomize `deploy/k8s` + Argo CD(Application `canggu`, 네임스페이스 `canggu-system`). 목표는 Helm(`deploy/helm/canggu-hub`, `deploy/helm/canggu-agent`) 일원화.
  - 이력(초기 범위: `make deploy` = `kubectl apply -k deploy/k8s` 직접 배포, 현재는 Argo CD 동기화로 대체).
