# STATUS — canggu
갱신: 2026-12-30 · 역할: integrator · 브랜치: feature/standardize-2026-12 (기준: canggu-platform)

## 현재
- 기능 완료(요구 10/10 + 자동조정 엔진·RBAC·Prometheus p95·운영 안전장치, [architecture 로드맵](architecture.md)). hub 0.1.33 / agent 0.1.17, 최초 로그인 변경 강제 구현(d696de5) 및 검토된 이미지 고정(ac42240).
- 배포는 Kustomize `deploy/k8s` + Argo CD(targetRevision `canggu-platform`). Helm 차트 2개는 부분 작성 상태(values-lab 없음, tag 0.0.1).

## 다음
- [ ] canggu-platform → main 병합 후 Argo targetRevision을 main으로 전환(승인 필요). `projects.yaml` default_branch(main)와 실제 작업 브랜치 불일치 해소(10-git: 장수 브랜치 배포 원본 해소 대상).
- [ ] Helm 일원화: `deploy/helm/canggu-hub`·`canggu-agent` 렌더 결과와 Kustomize `deploy/k8s`(RBAC·HTTPRoute·이미지 태그) diff 후 차트를 기준으로 통합, Kustomize는 이력으로 정리.
- [ ] 두 차트에 `values-lab.yaml` 추가(`helm lint`·`helm template -f values-lab.yaml` 통과). 실제 도메인은 values에 넣지 않고 Argo Application 쪽에 유지.
- [ ] 변경 전(최초 로그인 미완료) 승인·자동조정 설정 API 거부 검사(구 표준 미완료 항목).
- [ ] Argo CD source를 Helm 차트로 전환 시 소스·revision·values 연결과 동기화 차이 검증(Gitea 미러는 표준상 개인·K8s 테스트용, 필요 여부 사용자 결정).
- [ ] 공통 UI 갱신 후 계정·페이지 권한·테마 회귀 확인(web-standard 연동).
- [ ] 이미지 태그 정리: 현재 hub `ws-login-d696de5146d9`(web-standard release 태그) → 다음 정식 릴리스에서 semver 복귀, 회사 표준 `<git-sha12>`와의 관계 결정.
- [ ] 검증 환경: 이 호스트에 pytest 없음 → `make test` 실행 환경(venv) 마련.
- [ ] 선택 미구현(architecture): OIDC, React Flow 그래프, 멀티클러스터 2번째 등록, remediation quota clamp.

## 막힘
- canggu-platform → main 병합과 Argo targetRevision 전환: 사용자 승인 필요(랩 배포 원본 변경).
- 로컬 canggu-platform이 origin보다 2커밋 앞섬(d696de5, ac42240) — push 시 Argo 자동 배포되므로 승인 필요.

## 최근 검증
- 2026-12-30 `make test` → BLOCKED (호스트에 pytest 미설치)
- 2026-12-30 `/ai/scripts/hub check canggu --at /ai/.worktrees/canggu-standardize` → PASS (오류 0, 경고 1: values-lab.yaml 없음)

## 상세
- 문서: [architecture](architecture.md) · [operations](operations.md) · [rbac-model](rbac-model.md) · [remediation-rules](remediation-rules.md)
