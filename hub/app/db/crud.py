"""동기 DB 헬퍼. async 핸들러에서는 run_in_threadpool 로 호출한다."""

from __future__ import annotations

from datetime import datetime, timedelta, timezone

from sqlalchemy import select

from app.db.models import (
    Cluster,
    CommandAudit,
    KubeconfigGrant,
    ModeEvent,
    NamespaceMode,
    RuleConfig,
    User,
    UserPageGrant, FirstLogin,
)
from app.db.session import SessionLocal
from app.schemas import Command, Mode


def upsert_cluster_on_connect(
    cluster_id: str, agent_version: str, metrics_available: bool, default_frozen: bool
) -> Cluster:
    with SessionLocal() as db:
        c = db.get(Cluster, cluster_id)
        if c is None:
            c = Cluster(
                id=cluster_id,
                name=cluster_id,
                cluster_mode="OBSERVE",
                remediation_frozen=default_frozen,
            )
            db.add(c)
        c.agent_version = agent_version
        c.metrics_available = metrics_available
        c.connected = True
        c.last_seen = datetime.now(timezone.utc)
        db.commit()
        db.refresh(c)
        return c


def get_user(username: str) -> User | None:
    with SessionLocal() as db:
        return db.get(User, username)


def list_users() -> list[User]:
    with SessionLocal() as db:
        return list(db.scalars(select(User)))


def count_admins() -> int:
    with SessionLocal() as db:
        return len(list(db.scalars(select(User).where(User.role == "admin"))))


def delete_user(username: str) -> None:
    with SessionLocal() as db:
        u = db.get(User, username)
        if u is not None:
            grant = db.get(UserPageGrant, username)
            if grant is not None:
                db.delete(grant)
            state = db.get(FirstLogin, username)
            if state is not None:
                db.delete(state)
            db.delete(u)
            db.commit()


def update_user(
    username: str, *, role: str | None = None, scope_type: str | None = None,
    scope_ref: str | None = None, pw_hash: str | None = None, salt: str | None = None,
    pages: list[str] | None = None,
) -> None:
    with SessionLocal() as db:
        u = db.get(User, username)
        if u is None:
            return
        if role is not None:
            u.role = role
        if scope_type is not None:
            u.scope_type = scope_type
        if scope_ref is not None:
            u.scope_ref = scope_ref
        if pw_hash is not None and salt is not None:
            u.pw_hash, u.salt = pw_hash, salt
        if pages is not None:
            grant = db.get(UserPageGrant, username)
            if grant is None:
                db.add(UserPageGrant(username=username,pages=pages))
            else:
                grant.pages = pages
        db.commit()


def get_user_pages(username: str) -> list[str] | None:
    with SessionLocal() as db:
        grant = db.get(UserPageGrant,username)
        return None if grant is None else list(grant.pages)


def create_user(
    username: str, pw_hash: str, salt: str, role: str, scope_type: str = "cluster",
    scope_ref: str = "", pages: list[str] | None = None,
) -> None:
    with SessionLocal() as db:
        db.add(FirstLogin(username=username, pending=True))
        db.add(User(username=username, pw_hash=pw_hash, salt=salt, role=role,
                    scope_type=scope_type, scope_ref=scope_ref))
        if pages is not None:
            db.add(UserPageGrant(username=username,pages=pages))
        db.commit()


def update_cluster_liveness(cluster_id: str, metrics_available: bool) -> None:
    """텔레메트리 수신 시 last_seen + metrics 가용 여부 갱신."""
    with SessionLocal() as db:
        c = db.get(Cluster, cluster_id)
        if c is not None:
            c.metrics_available = metrics_available
            c.last_seen = datetime.now(timezone.utc)
            db.commit()


def mark_disconnected(cluster_id: str) -> None:
    with SessionLocal() as db:
        c = db.get(Cluster, cluster_id)
        if c is not None:
            c.connected = False
            db.commit()


def get_cluster(cluster_id: str) -> Cluster | None:
    with SessionLocal() as db:
        return db.get(Cluster, cluster_id)


def list_clusters() -> list[Cluster]:
    with SessionLocal() as db:
        return list(db.scalars(select(Cluster)))


def ns_modes(cluster_id: str) -> dict[str, str]:
    with SessionLocal() as db:
        rows = db.scalars(
            select(NamespaceMode).where(NamespaceMode.cluster_id == cluster_id)
        )
        return {r.namespace: r.mode for r in rows}


def cluster_mode_and_frozen(cluster_id: str) -> tuple[Mode, bool]:
    with SessionLocal() as db:
        c = db.get(Cluster, cluster_id)
        if c is None:
            return "OBSERVE", True
        return c.cluster_mode, c.remediation_frozen  # type: ignore[return-value]


def set_cluster_mode(cluster_id: str, mode: Mode, by: str) -> None:
    with SessionLocal() as db:
        c = db.get(Cluster, cluster_id)
        if c is None:
            return
        old = c.cluster_mode
        c.cluster_mode = mode
        db.add(ModeEvent(cluster_id=cluster_id, old_mode=old, new_mode=mode, changed_by=by))
        db.commit()


def _as_naive_utc(ts: datetime) -> datetime:
    return ts.astimezone(timezone.utc).replace(tzinfo=None) if ts.tzinfo is not None else ts


def _active_since(db, cluster_id: str, namespace: str) -> datetime | None:
    """해당 범위가 마지막으로 ACTIVE 로 바뀐 시각(UTC naive). 이력이 없으면 None."""
    ev = db.scalar(
        select(ModeEvent)
        .where(ModeEvent.cluster_id == cluster_id, ModeEvent.namespace == namespace,
               ModeEvent.new_mode == "ACTIVE")
        .order_by(ModeEvent.at.desc(), ModeEvent.id.desc())
        .limit(1)
    )
    return _as_naive_utc(ev.at) if ev else None


def active_scopes(cluster_id: str | None = None) -> list[dict]:
    """현재 ACTIVE 인 클러스터·네임스페이스와 ACTIVE 시작 시각."""
    out: list[dict] = []
    with SessionLocal() as db:
        q = select(Cluster).where(Cluster.cluster_mode == "ACTIVE")
        if cluster_id:
            q = q.where(Cluster.id == cluster_id)
        for c in db.scalars(q):
            out.append({"cluster_id": c.id, "namespace": "",
                        "since": _active_since(db, c.id, "")})
        q = select(NamespaceMode).where(NamespaceMode.mode == "ACTIVE")
        if cluster_id:
            q = q.where(NamespaceMode.cluster_id == cluster_id)
        for r in db.scalars(q):
            out.append({"cluster_id": r.cluster_id, "namespace": r.namespace,
                        "since": _active_since(db, r.cluster_id, r.namespace)})
    return out


def expire_active_modes(max_seconds: int, now: datetime | None = None) -> list[dict]:
    """max_seconds 를 넘긴 ACTIVE 를 OBSERVE 로 되돌리고 되돌린 범위 목록을 반환.

    ACTIVE 시작 이력이 없는(사고 이전 데이터 등) ACTIVE 도 기한 초과로 보고 되돌린다.
    """
    if max_seconds <= 0:
        return []
    now = _as_naive_utc(now) if now else datetime.now(timezone.utc).replace(tzinfo=None)
    expired = [
        s for s in active_scopes()
        if s["since"] is None or (now - s["since"]).total_seconds() >= max_seconds
    ]
    for s in expired:
        if s["namespace"]:
            set_namespace_mode(s["cluster_id"], s["namespace"], "OBSERVE", "system:auto-revert")
        else:
            set_cluster_mode(s["cluster_id"], "OBSERVE", "system:auto-revert")
    return expired


def list_mode_events(cluster_id: str, limit: int = 50) -> list[dict]:
    with SessionLocal() as db:
        rows = db.scalars(
            select(ModeEvent).where(ModeEvent.cluster_id == cluster_id)
            .order_by(ModeEvent.at.desc(), ModeEvent.id.desc()).limit(limit)
        )
        return [{"namespace": r.namespace, "old_mode": r.old_mode, "new_mode": r.new_mode,
                 "changed_by": r.changed_by,
                 "at": _as_naive_utc(r.at).isoformat() + "Z"} for r in rows]


def set_namespace_mode(cluster_id: str, namespace: str, mode: Mode, by: str) -> None:
    with SessionLocal() as db:
        row = db.scalar(
            select(NamespaceMode).where(
                NamespaceMode.cluster_id == cluster_id, NamespaceMode.namespace == namespace
            )
        )
        old = row.mode if row else ""
        if row is None:
            db.add(NamespaceMode(cluster_id=cluster_id, namespace=namespace, mode=mode))
        else:
            row.mode = mode
        db.add(
            ModeEvent(
                cluster_id=cluster_id, namespace=namespace, old_mode=old, new_mode=mode, changed_by=by
            )
        )
        db.commit()


def set_frozen(cluster_id: str, frozen: bool) -> None:
    with SessionLocal() as db:
        c = db.get(Cluster, cluster_id)
        if c is not None:
            c.remediation_frozen = frozen
            db.commit()


def seed_rule_configs(catalog: list[dict]) -> None:
    with SessionLocal() as db:
        for r in catalog:
            if db.get(RuleConfig, r["id"]) is None:
                db.add(RuleConfig(rule_id=r["id"], enabled=True, auto_apply="default"))
        db.commit()


def get_rule_configs() -> dict[str, dict]:
    with SessionLocal() as db:
        return {
            r.rule_id: {"enabled": r.enabled, "auto_apply": r.auto_apply}
            for r in db.scalars(select(RuleConfig))
        }


def set_rule_config(rule_id: str, enabled: bool | None, auto_apply: str | None) -> None:
    with SessionLocal() as db:
        r = db.get(RuleConfig, rule_id)
        if r is None:
            r = RuleConfig(rule_id=rule_id)
            db.add(r)
        if enabled is not None:
            r.enabled = enabled
        if auto_apply is not None:
            r.auto_apply = auto_apply
        db.commit()


def record_command(cmd: Command, rule_id: str, risk_tier: str, mode_at_issue: str) -> None:
    with SessionLocal() as db:
        db.add(
            CommandAudit(
                command_id=cmd.command_id,
                command_seq=cmd.command_seq,
                cluster_id=cmd.cluster_id,
                namespace=cmd.namespace,
                target_kind=cmd.target_kind,
                target_name=cmd.target_name,
                rule_id=rule_id,
                action_type=cmd.type,
                patch=cmd.patch,
                risk_tier=risk_tier,
                dry_run=cmd.dry_run,
                mode_at_issue=mode_at_issue,
                issued_by=cmd.issued_by,
                phase="ISSUED",
            )
        )
        db.commit()


def recent_auto_applies(
    cluster_id: str, namespace: str, kind: str, name: str, rule_id: str, window_seconds: float
) -> int:
    """창 안에서 엔진이 같은 대상·규칙으로 실제(dry_run 아님) 발송한 명령 수(실패 제외)."""
    cutoff = datetime.now(timezone.utc).replace(tzinfo=None) - timedelta(seconds=window_seconds)
    with SessionLocal() as db:
        rows = db.scalars(
            select(CommandAudit.issued_at).where(
                CommandAudit.cluster_id == cluster_id,
                CommandAudit.namespace == namespace,
                CommandAudit.target_kind == kind,
                CommandAudit.target_name == name,
                CommandAudit.rule_id == rule_id,
                CommandAudit.issued_by == "engine",
                CommandAudit.dry_run.is_(False),
                CommandAudit.phase != "FAILED",
            ).order_by(CommandAudit.issued_at.desc()).limit(50)
        ).all()
    n = 0
    for ts in rows:
        # SQLite 는 naive, Postgres 는 aware → UTC naive 로 정규화해 비교.
        if ts.tzinfo is not None:
            ts = ts.astimezone(timezone.utc).replace(tzinfo=None)
        if ts >= cutoff:
            n += 1
    return n


def update_command_phase(
    command_id: str,
    phase: str,
    rv_before: str = "",
    rv_after: str = "",
    error: str = "",
) -> None:
    with SessionLocal() as db:
        c = db.get(CommandAudit, command_id)
        if c is None:
            return
        c.phase = phase
        if rv_before:
            c.resource_version_before = rv_before
        if rv_after:
            c.resource_version_after = rv_after
        if error:
            c.error = error[:1024]
        if phase in ("APPLIED", "FAILED", "SKIPPED_OBSERVE", "SKIPPED_SCOPE", "EXPIRED"):
            c.resolved_at = datetime.now(timezone.utc)
        db.commit()


def record_kubeconfig_grant(
    cluster_id: str, namespace: str, role: str, sa_name: str, ttl: int, issued_by: str
) -> None:
    with SessionLocal() as db:
        db.add(KubeconfigGrant(cluster_id=cluster_id, namespace=namespace, role=role,
                               sa_name=sa_name, ttl_seconds=ttl, issued_by=issued_by))
        db.commit()


def recent_grants(cluster_id: str | None, limit: int = 100) -> list[KubeconfigGrant]:
    with SessionLocal() as db:
        stmt = select(KubeconfigGrant).order_by(KubeconfigGrant.issued_at.desc()).limit(limit)
        if cluster_id:
            stmt = stmt.where(KubeconfigGrant.cluster_id == cluster_id)
        return list(db.scalars(stmt))


def recent_commands(cluster_id: str | None, limit: int = 100) -> list[CommandAudit]:
    with SessionLocal() as db:
        stmt = select(CommandAudit).order_by(CommandAudit.issued_at.desc()).limit(limit)
        if cluster_id:
            stmt = stmt.where(CommandAudit.cluster_id == cluster_id)
        return list(db.scalars(stmt))


def first_login(username):
    with SessionLocal() as db:
        return db.get(FirstLogin, username)


def replace_password(username, previous, password_hash, salt):
    from sqlalchemy import update
    with SessionLocal() as db:
        changed = db.execute(update(User).where(User.username == username, User.pw_hash == previous)
                             .values(pw_hash=password_hash, salt=salt))
        if changed.rowcount != 1:
            return False
        db.merge(FirstLogin(username=username, pending=False))
        db.commit()
        return True
