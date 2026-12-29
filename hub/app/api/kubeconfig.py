"""네임스페이스별 SA/kubeconfig 발급(기능 #9). admin 전용.

agent 가 NS 에 SA + RoleBinding(내장 ClusterRole admin|edit|view) 생성 후 TokenRequest
단기 bound token 으로 kubeconfig 를 만들어 반환한다. hub 는 토큰을 저장하지 않고 메타데이터만 감사.
"""

from __future__ import annotations

import uuid
from typing import Literal

from fastapi import APIRouter, Depends, HTTPException, Query
from pydantic import BaseModel
from starlette.concurrency import run_in_threadpool

from app.agentlink.manager import hub
from app.core import auth, scope
from app.db import crud
from app.schemas import Command

router = APIRouter(prefix="/api/clusters", tags=["kubeconfig"])


class IssueBody(BaseModel):
    namespace: str
    role: Literal["admin", "edit", "view"] = "view"
    sa_name: str = ""
    ttl_seconds: int = 3600


@router.post("/{cluster_id}/kubeconfig")
async def issue_kubeconfig(
    cluster_id: str, body: IssueBody, p: auth.Principal = Depends(auth.require_admin)
) -> dict:
    scope.effective_namespace(p, cluster_id, body.namespace)  # 스코프 밖이면 403
    if cluster_id not in hub.agents:
        raise HTTPException(409, "agent 미접속")
    sa_name = body.sa_name or f"canggu-{body.role}"
    ttl = max(600, min(body.ttl_seconds, 86400))  # 10분~24시간

    seq = hub._seq.get(cluster_id, 0) + 1
    hub._seq[cluster_id] = seq
    cmd = Command(
        command_id=str(uuid.uuid4()),
        command_seq=seq,
        cluster_id=cluster_id,
        namespace=body.namespace,
        target_kind="ServiceAccount",
        target_name=sa_name,
        type="issue-kubeconfig",
        patch={"role": body.role, "sa_name": sa_name, "ttl_seconds": ttl},
        issued_by=p.username,
    )
    # 감사(메타데이터). patch 에는 토큰이 없음(role/sa_name/ttl 만).
    await run_in_threadpool(crud.record_command, cmd, "kubeconfig", "high", "MANUAL")

    try:
        result = await hub.request_command(cmd, timeout=25.0)
    except Exception as e:  # noqa: BLE001
        raise HTTPException(504, f"발급 시간 초과/실패: {e}") from e
    if result.phase != "APPLIED" or not result.payload:
        raise HTTPException(502, f"발급 실패: {result.error or result.phase}")

    await run_in_threadpool(
        crud.record_kubeconfig_grant, cluster_id, body.namespace, body.role, sa_name, ttl, p.username
    )
    await hub.broadcast_event({
        "kind": "kubeconfig_issued", "cluster_id": cluster_id, "namespace": body.namespace,
        "role": body.role, "sa": sa_name, "by": p.username,
    })
    # payload(kubeconfig, 토큰 포함)는 응답으로만 전달, 저장하지 않음.
    return {"kubeconfig": result.payload, "namespace": body.namespace, "role": body.role,
            "sa_name": sa_name, "ttl_seconds": ttl}


@router.get("/{cluster_id}/kubeconfig-grants")
async def list_grants(
    cluster_id: str, p: auth.Principal = Depends(auth.require_user),
    limit: int = Query(50, le=200),
) -> list[dict]:
    allowed = scope.resolve_scope(p, cluster_id)
    rows = await run_in_threadpool(crud.recent_grants, cluster_id, limit)
    if allowed:
        rows = [r for r in rows if r.namespace == allowed]
    return [{
        "namespace": r.namespace, "role": r.role, "sa_name": r.sa_name,
        "ttl_seconds": r.ttl_seconds, "issued_by": r.issued_by,
        "issued_at": r.issued_at.isoformat() if r.issued_at else None,
    } for r in rows]
