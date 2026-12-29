import { firstLogin } from "./first-login";
import { Fragment, useCallback, useEffect, useRef, useState } from "react";
import {
  api, BASE, clearToken, Cluster, Command, getToken, Issue, K8sEvent, Me, OpContainer, Operating,
  OpWorkload, Pod, RouteEdge, Service,
  setToken, StorageLink, Workload,
  type ModeEvents,
} from "./api";

type LiveEvent = Record<string, unknown> & { kind: string; ts?: string };
type EditState = {
  ns: string; kind: string; name: string; container: string;
  reqCpu: string; reqMem: string; limCpu: string; limMem: string;
};

async function checkedUser() {
  const session = await api.session();
  if (session.mustChangePassword) {
    firstLogin(api.firstChange, () => { clearToken(); location.reload(); });
    return null;
  }
  return api.me();
}

export default function App() {
  const [me, setMe] = useState<Me | null>(null);
  const [authReady, setAuthReady] = useState(false);
  const [clusters, setClusters] = useState<Cluster[]>([]);
  const [selected, setSelected] = useState<string>("");
  const [namespaces, setNamespaces] = useState<string[]>([]);
  const [nsModes, setNsModes] = useState<Record<string, string>>({});
  const [ns, setNs] = useState<string>("all");
  const [pods, setPods] = useState<Pod[]>([]);
  const [services, setServices] = useState<Service[]>([]);
  const [workloads, setWorkloads] = useState<Workload[]>([]);
  const [storage, setStorage] = useState<StorageLink[]>([]);
  const [routes, setRoutes] = useState<RouteEdge[]>([]);
  const [k8sEvents, setK8sEvents] = useState<K8sEvent[]>([]);
  const [issues, setIssues] = useState<Issue[]>([]);
  const [operating, setOperating] = useState<Operating | null>(null);
  const [commands, setCommands] = useState<Command[]>([]);
  const [summary, setSummary] = useState<Awaited<ReturnType<typeof api.summary>> | null>(null);
  const [events, setEvents] = useState<LiveEvent[]>([]);
  const [err, setErr] = useState<string>("");
  const [edit, setEdit] = useState<EditState | null>(null);
  const [pwOpen, setPwOpen] = useState(false);
  const [refreshMs, setRefreshMs] = useState<number>(
    () => Number(localStorage.getItem("canggu_refresh") ?? 60000),
  );
  function changeRefresh(ms: number) {
    setRefreshMs(ms);
    localStorage.setItem("canggu_refresh", String(ms));
  }

  const cluster = clusters.find((c) => c.id === selected);
  const isAdmin = me?.role === "admin";

  // 인증 부트스트랩: 저장된 토큰 검증 + 401 시 로그아웃.
  useEffect(() => {
    const onUnauth = () => setMe(null);
    window.addEventListener("canggu-unauth", onUnauth);
    if (getToken()) {
      checkedUser().then(setMe).catch(() => clearToken()).finally(() => setAuthReady(true));
    } else {
      setAuthReady(true);
    }
    return () => window.removeEventListener("canggu-unauth", onUnauth);
  }, []);

  const refreshClusters = useCallback(async () => {
    if (!me) return;
    try {
      const cs = await api.clusters();
      setClusters(cs);
      if (!selected && cs.length) setSelected(cs[0].id);
    } catch (e) {
      setErr(String(e));
    }
  }, [selected, me]);

  const refreshData = useCallback(async () => {
    if (!selected || !me) return;
    try {
      const d = await api.dashboard(selected, ns);
      if (d.clusters) setClusters(d.clusters);
      setNamespaces(d.namespaces ?? []);
      setNsModes(d.namespace_modes ?? {});
      setPods(d.pods ?? []);
      setServices(d.services ?? []);
      setWorkloads(d.workloads ?? []);
      setStorage(d.storage ?? []);
      setRoutes(d.routes ?? []);
      setIssues(d.issues ?? []);
      setCommands(d.commands ?? []);
      setK8sEvents(d.events ?? []);
      setOperating(d.operating);
      setSummary(d.summary);
      setErr("");
    } catch (e) {
      setErr(String(e));
    }
  }, [selected, ns, me]);

  // 클러스터 목록은 선택 전까지만 따로 조회. 선택 후에는 대시보드 묶음 응답에 포함된다.
  useEffect(() => {
    if (selected) return;
    refreshClusters();
    if (refreshMs <= 0) return;
    const t = setInterval(refreshClusters, refreshMs);
    return () => clearInterval(t);
  }, [refreshClusters, refreshMs, selected]);

  // 주기 새로고침: 탭이 보이지 않으면 건너뛰고, 다시 보이면 즉시 1회 갱신.
  useEffect(() => {
    refreshData();
    const onVisible = () => { if (document.visibilityState === "visible") refreshData(); };
    document.addEventListener("visibilitychange", onVisible);
    const t = refreshMs > 0
      ? setInterval(() => { if (document.visibilityState === "visible") refreshData(); }, refreshMs)
      : undefined;
    return () => {
      document.removeEventListener("visibilitychange", onVisible);
      if (t) clearInterval(t);
    };
  }, [refreshData, refreshMs]);

  // 라이브 이벤트로 인한 갱신은 짧은 시간에 몰려 와도 1회로 합친다.
  const refreshDataRef = useRef(refreshData);
  refreshDataRef.current = refreshData;
  const pendingRefresh = useRef<number | undefined>(undefined);
  const scheduleRefresh = useCallback(() => {
    if (pendingRefresh.current !== undefined) return;
    pendingRefresh.current = window.setTimeout(() => {
      pendingRefresh.current = undefined;
      refreshDataRef.current();
    }, 1000);
  }, []);

  // 라이브 피드 WebSocket
  const wsRef = useRef<WebSocket | null>(null);
  useEffect(() => {
    if (!me) return;
    const proto = location.protocol === "https:" ? "wss" : "ws";
    const ws = new WebSocket(
      `${proto}://${location.host}${BASE}live/ws?token=${encodeURIComponent(getToken())}`,
    );
    wsRef.current = ws;
    ws.onmessage = (m) => {
      const ev = JSON.parse(m.data) as LiveEvent;
      setEvents((prev) => [ev, ...prev].slice(0, 60));
      if (["command_result", "mode_changed", "freeze_changed"].includes(ev.kind)) {
        scheduleRefresh();
      }
    };
    ws.onclose = () => (wsRef.current = null);
    return () => ws.close();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [me]);

  async function toggleMode() {
    if (!cluster) return;
    const next = cluster.cluster_mode === "ACTIVE" ? "OBSERVE" : "ACTIVE";
    if (next === "ACTIVE" && !confirm(ACTIVE_WARNING(`클러스터 ${cluster.name} 전체`))) return;
    try {
      await api.setClusterMode(cluster.id, next);
    } catch (e) {
      alert("모드 변경 실패: " + e);
    }
    refreshClusters();
  }
  async function toggleFreeze() {
    if (!cluster) return;
    await api.setFreeze(cluster.id, !cluster.remediation_frozen);
    refreshClusters();
  }
  async function toggleNsMode() {
    if (!selected || ns === "all") return;
    const cur = nsModes[ns] ?? cluster?.cluster_mode ?? "OBSERVE";
    const next = cur === "ACTIVE" ? "OBSERVE" : "ACTIVE";
    if (next === "ACTIVE" && !confirm(ACTIVE_WARNING(`네임스페이스 ${ns}`))) return;
    try {
      await api.setNamespaceMode(selected, ns, next);
    } catch (e) {
      alert("모드 변경 실패: " + e);
    }
    refreshData();
  }
  async function apply(fp: string, dry: boolean) {
    if (!selected) return;
    try {
      await api.applyIssue(selected, fp, dry);
      refreshData();
    } catch (e) {
      alert("적용 실패: " + e);
    }
  }
  async function applyEdit(dry: boolean) {
    if (!selected || !edit) return;
    const res: Record<string, Record<string, string>> = {};
    if (edit.reqCpu || edit.reqMem)
      res.requests = { ...(edit.reqCpu && { cpu: edit.reqCpu }), ...(edit.reqMem && { memory: edit.reqMem }) };
    if (edit.limCpu || edit.limMem)
      res.limits = { ...(edit.limCpu && { cpu: edit.limCpu }), ...(edit.limMem && { memory: edit.limMem }) };
    if (!res.requests && !res.limits) {
      alert("변경할 값을 입력하세요");
      return;
    }
    const patch = { spec: { template: { spec: { containers: [{ name: edit.container, resources: res }] } } } };
    try {
      await api.patchWorkload(selected, edit.ns, edit.kind, edit.name, patch, dry);
      if (!dry) setEdit(null);
      refreshData();
    } catch (e) {
      alert("편집 적용 실패: " + e);
    }
  }

  if (authReady && !me) return <Login onLogin={setMe} />;
  if (!me) return <div className="app"><div className="empty">로딩 중…</div></div>;

  function goHome() {
    setNs("all");
    setEdit(null);
    setPwOpen(false);
    window.scrollTo({ top: 0, behavior: "smooth" });
  }

  return (
    <div className="app">
      <header>
        <h1 className="brand" onClick={goHome} title="처음 페이지로">Kubernetes 자동 운영</h1>
        <div className="spacer" />
        {cluster?.stale && (
          <span className="stale-badge">
            ⚠ 데이터 오래됨{cluster.data_age_seconds != null ? ` (${cluster.data_age_seconds}s)` : ""}
            {!cluster.connected && " · agent 미접속"}
          </span>
        )}
        <button title="지금 새로고침" onClick={() => refreshData()}>
          🔄 새로고침
        </button>
        <label className="stat">
          <select value={refreshMs} onChange={(e) => changeRefresh(Number(e.target.value))}>
            <option value={10000}>10초</option>
            <option value={30000}>30초</option>
            <option value={60000}>1분</option>
            <option value={600000}>10분</option>
            <option value={0}>새로고침 안함</option>
          </select>
        </label>
        <span className="stat">
          👤 {me.username} · {me.role}
          {me.role !== "admin" && " (읽기전용)"}
        </span>
        <button onClick={() => setPwOpen(true)}>비밀번호 변경</button>
        <button onClick={() => { clearToken(); setMe(null); }}>로그아웃</button>
        <select value={selected} onChange={(e) => setSelected(e.target.value)}>
          {clusters.length === 0 && <option value="">(클러스터 없음)</option>}
          {clusters.map((c) => (
            <option key={c.id} value={c.id}>
              {c.name} {c.connected ? "🟢" : "⚪"}
            </option>
          ))}
        </select>
      </header>

      {err && <div className="err">{err}</div>}

      {cluster && (
        <section className="controls">
          <div className={`mode ${cluster.cluster_mode}`}>
            모드: <b>{cluster.cluster_mode === "ACTIVE" ? "자동조정(ACTIVE)" : "관찰전용(OBSERVE)"}</b>
            {cluster.cluster_mode === "ACTIVE" && cluster.active_until && (
              <span className="stat"> · {fmtLocal(cluster.active_until)} 자동 복귀</span>
            )}
            {isAdmin && (
              <button onClick={toggleMode}>
                {cluster.cluster_mode === "ACTIVE" ? "관찰전용으로" : "자동조정으로"}
              </button>
            )}
          </div>
          <div className={`freeze ${cluster.remediation_frozen ? "on" : ""}`}>
            {cluster.remediation_frozen ? "🧊 Freeze 됨" : "freeze 해제"}
            {isAdmin && (
              <button onClick={toggleFreeze}>
                {cluster.remediation_frozen ? "해제" : "전역 freeze"}
              </button>
            )}
          </div>
          <div className="stat">agent {cluster.agent_version || "-"}</div>
          <div className="stat">metrics {cluster.metrics_available ? "✓" : "✗"}</div>
          <div className="stat">🔁 재기동 {cluster.restarting_pods}</div>
          <div className="stat">🔴 비정상 SVC {cluster.unhealthy_services}</div>
          <div className="spacer" />
          <label>
            Namespace{" "}
            <select value={ns} onChange={(e) => setNs(e.target.value)}>
              <option value="all">전체</option>
              {namespaces.map((n) => (
                <option key={n} value={n}>{n}</option>
              ))}
            </select>
          </label>
          {ns !== "all" && (() => {
            const nsMode = nsModes[ns] ?? cluster.cluster_mode;
            const effective =
              cluster.cluster_mode === "OBSERVE" || nsMode === "OBSERVE" ? "OBSERVE" : "ACTIVE";
            return (
              <div className={`mode ${effective}`}>
                NS <b>{ns}</b> 유효모드 <b>{effective}</b>
                <span className="stat">(override: {nsModes[ns] ?? "상속"})</span>
                {isAdmin && (
                  <button onClick={toggleNsMode}>
                    {(nsModes[ns] ?? cluster.cluster_mode) === "ACTIVE" ? "이 NS 관찰전용" : "이 NS 자동조정"}
                  </button>
                )}
              </div>
            );
          })()}
        </section>
      )}

      {summary && (
        <section className="overview">
          <div className={`tile score s${summary.health_score >= 90 ? "ok" : summary.health_score >= 70 ? "warn" : "crit"}`}>
            <div className="tile-v">{summary.health_score}</div>
            <div className="tile-l">헬스 스코어</div>
          </div>
          <div className="tile"><div className="tile-v">{summary.issues_total}</div><div className="tile-l">이슈</div></div>
          <div className="tile"><div className="tile-v crit">{summary.issues_by_severity.critical ?? 0}</div><div className="tile-l">critical</div></div>
          <div className="tile"><div className="tile-v warn">{summary.issues_by_severity.warn ?? 0}</div><div className="tile-l">warn</div></div>
          <div className="tile"><div className="tile-v">{summary.restarting_pods}</div><div className="tile-l">재기동 Pod</div></div>
          <div className="tile"><div className="tile-v">{summary.unhealthy_services}</div><div className="tile-l">비정상 SVC</div></div>
          <div className="tile"><div className="tile-v">{summary.unbound_pvcs}</div><div className="tile-l">미바인딩 PVC</div></div>
          <div className="tile"><div className="tile-v">{summary.workloads_single_node}</div><div className="tile-l">노드 미분산</div></div>
          <div className="tile"><div className="tile-v warn">{summary.warning_events ?? 0}</div><div className="tile-l">경고 이벤트{summary.warning_events_noise ? ` (+${summary.warning_events_noise} 제외)` : ""}</div></div>
        </section>
      )}

      <div className="grid">
        <OperatingPanel
          data={operating} isAdmin={!!isAdmin} onApply={apply}
          onEdit={(w, c) => setEdit({
            ns: w.namespace, kind: w.kind, name: w.name, container: c.name,
            reqCpu: c.requests.cpu, reqMem: c.requests.memory,
            limCpu: c.limits.cpu, limMem: c.limits.memory,
          })}
        />

        <Panel title={`이슈 & 해결 제안 (${issues.length})`}>
          {issues.length === 0 && <div className="empty">이슈 없음</div>}
          {issues.map((i) => (
            <div key={i.fingerprint} className={`issue sev-${i.severity}`}>
              <div className="issue-title">
                <span className={`badge ${i.severity}`}>{i.rule_id}</span> {i.title}
              </div>
              <div className="issue-detail">{i.detail}</div>
              <div className="issue-detail mono">{JSON.stringify(i.evidence)}</div>
              <div className="issue-foot">
                <span className={`disp ${i.disposition}`}>{i.disposition}</span>
                {isAdmin && i.suggested_action && (
                  <>
                    <button onClick={() => apply(i.fingerprint, true)}>Dry-run</button>
                    <button className="primary" onClick={() => apply(i.fingerprint, false)}>
                      적용
                    </button>
                  </>
                )}
              </div>
            </div>
          ))}
        </Panel>

        <Panel title="자동조정 라이브 피드">
          {events.length === 0 && <div className="empty">대기 중…</div>}
          <ul className="feed">
            {events.map((e, idx) => (
              <li key={idx}>
                <span className={`ev ${e.kind}`}>{e.kind}</span>{" "}
                <span className="mono">{summarize(e)}</span>
              </li>
            ))}
          </ul>
        </Panel>

        <Panel title={`Services 헬스 (${services.filter((s) => !s.healthy).length} 비정상 / ${services.length})`}>
          {services.length === 0 && <div className="empty">서비스 없음</div>}
          <table>
            <thead>
              <tr><th>상태</th><th>Namespace</th><th>Service</th><th>Type</th><th>Endpoints</th></tr>
            </thead>
            <tbody>
              {[...services].sort((a, b) => Number(a.healthy) - Number(b.healthy)).map((s) => (
                <tr key={s.namespace + s.name} className={s.healthy ? "" : "warn-row"}>
                  <td>{s.healthy ? "🟢" : "🔴"}</td>
                  <td>{s.namespace}</td>
                  <td>{s.name}</td>
                  <td>{s.type}</td>
                  <td className="mono">{s.ready_endpoints}/{s.desired_endpoints}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </Panel>

        <Panel title={`Workloads · 사용량 vs requests (${workloads.length})`} wide>
          <table>
            <thead>
              <tr>
                <th>Namespace</th><th>Workload</th><th>Ready</th><th>Nodes</th>
                <th>Container</th><th>CPU (usage/req)</th><th>Mem (usage/req)</th><th></th>
              </tr>
            </thead>
            <tbody>
              {workloads.flatMap((w) =>
                w.containers.map((c) => (
                  <tr key={w.namespace + w.name + c.name}
                      className={w.distinct_nodes < 2 && w.replicas_desired > 1 ? "warn-row" : ""}>
                    <td>{w.namespace}</td>
                    <td>{w.kind}/{w.name}</td>
                    <td>{w.replicas_ready}/{w.replicas_desired}</td>
                    <td>{w.distinct_nodes < 2 && w.replicas_desired > 1 ? `⚠️ ${w.distinct_nodes}` : w.distinct_nodes}</td>
                    <td>{c.name}</td>
                    <td className="mono">{c.usage_p95.cpu || "-"} / {c.requests.cpu || "unset"}</td>
                    <td className="mono">{c.usage_p95.memory || "-"} / {c.requests.memory || "unset"}</td>
                    <td>
                      {isAdmin && w.kind !== "DaemonSet" && (
                        <button onClick={() => setEdit({
                          ns: w.namespace, kind: w.kind, name: w.name, container: c.name,
                          reqCpu: c.requests.cpu, reqMem: c.requests.memory,
                          limCpu: c.limits.cpu, limMem: c.limits.memory,
                        })}>편집</button>
                      )}
                    </td>
                  </tr>
                )),
              )}
            </tbody>
          </table>
        </Panel>

        <Panel title={`Pods (${pods.length})`} wide>
          <table>
            <thead>
              <tr>
                <th>Namespace</th><th>Pod</th><th>Node</th><th>Phase</th>
                <th>Restarts</th><th>Waiting</th>
              </tr>
            </thead>
            <tbody>
              {pods.map((p) => (
                <tr key={p.namespace + p.name} className={p.restart_count > 0 ? "warn-row" : ""}>
                  <td>{p.namespace}</td>
                  <td>{p.name}</td>
                  <td>{p.node}</td>
                  <td>{p.phase}</td>
                  <td>{p.restart_count > 0 ? `🔁 ${p.restart_count}` : p.restart_count}</td>
                  <td className="mono">{p.waiting_reason || p.last_terminated_reason}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </Panel>

        <Panel title={`HTTPRoute 트래픽 흐름 (${routes.length})`} wide>
          {routes.length === 0 && <div className="empty">HTTPRoute 없음</div>}
          <div className="flows">
            {routes.map((r, i) => (
              <div className="flow" key={i}>
                <span className="node host">🌐 {r.hostname || "*"}{r.path}</span>
                <span className="arrow">→</span>
                <span className="node gw">🚪 {r.gateway || "gateway"}</span>
                <span className="arrow">→</span>
                <span className="node route">🧭 {r.namespace}/{r.httproute}</span>
                <span className="arrow">→</span>
                <span className="node svc">
                  ⚙️ {r.backend_service}:{r.backend_port}
                  {r.weight !== 1 && <em> w={r.weight}</em>}
                </span>
              </div>
            ))}
          </div>
        </Panel>

        <Panel title={`스토리지 토폴로지 SC↔PV↔PVC↔워크로드 (${storage.length})`} wide>
          {storage.length === 0 && <div className="empty">PVC 없음</div>}
          <table>
            <thead>
              <tr>
                <th>상태</th><th>Namespace</th><th>StorageClass</th><th>PV</th>
                <th>PVC</th><th>용량</th><th>사용 워크로드</th>
              </tr>
            </thead>
            <tbody>
              {[...storage].sort((a, b) => (a.phase === "Bound" ? 1 : 0) - (b.phase === "Bound" ? 1 : 0))
                .map((s, i) => (
                <tr key={i} className={s.phase !== "Bound" ? "warn-row" : ""}>
                  <td>{s.phase === "Bound" ? "🟢" : "🟡"} {s.phase}</td>
                  <td>{s.namespace}</td>
                  <td>{s.storage_class || "-"}</td>
                  <td className="mono">{s.pv || "(미바인딩)"}</td>
                  <td>{s.pvc}</td>
                  <td className="mono">{s.capacity || "-"}</td>
                  <td>{s.bound_workloads.join(", ") || "-"}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </Panel>

        <Panel title={`Kubernetes 경고 이벤트 (${k8sEvents.length})`} wide>
          {k8sEvents.length === 0 && <div className="empty">경고 이벤트 없음</div>}
          <table>
            <thead>
              <tr><th>시각</th><th>Namespace</th><th>Reason</th><th>대상</th><th>횟수</th><th>메시지</th></tr>
            </thead>
            <tbody>
              {k8sEvents.slice(0, 100).map((e, i) => (
                <tr key={i} className={e.count >= 5 ? "warn-row" : ""}>
                  <td className="mono">{e.last_seen?.slice(0, 19).replace("T", " ")}</td>
                  <td>{e.namespace}</td>
                  <td><span className="badge warn">{e.reason}</span></td>
                  <td className="mono">{e.involved_kind}/{e.involved_name}</td>
                  <td>{e.count > 1 ? `×${e.count}` : e.count}</td>
                  <td className="mono ev-msg">{e.message}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </Panel>

        <Panel title="명령 감사 원장" wide>
          <table>
            <thead>
              <tr>
                <th>시각</th><th>NS</th><th>대상</th><th>규칙</th><th>모드</th>
                <th>발행자</th><th>상태</th><th>rv</th>
              </tr>
            </thead>
            <tbody>
              {commands.map((c) => (
                <tr key={c.command_id}>
                  <td className="mono">{c.issued_at?.slice(11, 19)}</td>
                  <td>{c.namespace}</td>
                  <td>{c.target}</td>
                  <td>{c.rule_id}</td>
                  <td>{c.mode_at_issue}</td>
                  <td>{c.issued_by}</td>
                  <td className={`phase ${c.phase}`}>{c.phase}{c.dry_run ? " (dry)" : ""}</td>
                  <td className="mono">{c.resource_version_before}→{c.resource_version_after}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </Panel>

        {cluster && <>
          <AccessPanel key={cluster.id} cluster={cluster.id} namespaces={namespaces} isAdmin={!!isAdmin} />
          <VeleroPanel key={cluster.id + "-velero"} cluster={cluster.id} namespaces={namespaces} isAdmin={!!isAdmin} />
        </>}
        <RulesPanel isAdmin={!!isAdmin} />
        <UsersPanel isAdmin={!!isAdmin} clusterId={selected} />
        <ModeHistoryPanel isAdmin={!!isAdmin} clusterId={selected} />
      </div>

      {pwOpen && <ChangePasswordModal onClose={() => setPwOpen(false)} />}

      {edit && (
        <div className="modal-backdrop" onClick={() => setEdit(null)}>
          <div className="modal" onClick={(e) => e.stopPropagation()}>
            <h3>수동 리소스 편집</h3>
            <div className="mono edit-target">
              {edit.kind}/{edit.name} · ns={edit.ns} · container={edit.container}
            </div>
            <div className="edit-grid">
              <label>requests.cpu
                <input value={edit.reqCpu} placeholder="예: 250m"
                  onChange={(e) => setEdit({ ...edit, reqCpu: e.target.value })} /></label>
              <label>requests.memory
                <input value={edit.reqMem} placeholder="예: 256Mi"
                  onChange={(e) => setEdit({ ...edit, reqMem: e.target.value })} /></label>
              <label>limits.cpu
                <input value={edit.limCpu} placeholder="예: 500m"
                  onChange={(e) => setEdit({ ...edit, limCpu: e.target.value })} /></label>
              <label>limits.memory
                <input value={edit.limMem} placeholder="예: 512Mi"
                  onChange={(e) => setEdit({ ...edit, limMem: e.target.value })} /></label>
            </div>
            <div className="edit-actions">
              <button onClick={() => setEdit(null)}>취소</button>
              <button onClick={() => applyEdit(true)}>Dry-run</button>
              <button className="primary" onClick={() => applyEdit(false)}>적용</button>
            </div>
            <div className="stat">※ 적용 시 hub→agent 로 strategic-merge patch 가 전송되고 감사 원장에 기록됩니다.</div>
          </div>
        </div>
      )}
    </div>
  );
}

function ChangePasswordModal({ onClose }: { onClose: () => void }) {
  const [oldp, setOldp] = useState("");
  const [newp, setNewp] = useState("");
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState("");
  async function submit() {
    setBusy(true); setErr("");
    try {
      await api.changePassword(oldp, newp);
      alert("비밀번호가 변경되었습니다.");
      onClose();
    } catch (e) { setErr(String(e).includes("403") ? "현재 비밀번호가 올바르지 않습니다" : String(e)); }
    finally { setBusy(false); }
  }
  return (
    <div className="modal-backdrop" onClick={onClose}>
      <div className="modal" onClick={(e) => e.stopPropagation()}>
        <h3>비밀번호 변경</h3>
        <div className="edit-grid" style={{ gridTemplateColumns: "1fr" }}>
          <label>현재 비밀번호
            <input type="password" value={oldp} onChange={(e) => setOldp(e.target.value)} autoFocus /></label>
          <label>새 비밀번호 (6자 이상)
            <input type="password" value={newp} onChange={(e) => setNewp(e.target.value)} /></label>
        </div>
        {err && <div className="err">{err}</div>}
        <div className="edit-actions">
          <button onClick={onClose}>취소</button>
          <button className="primary" disabled={busy || !oldp || !newp} onClick={submit}>변경</button>
        </div>
      </div>
    </div>
  );
}

function Login({ onLogin }: { onLogin: (me: Me) => void }) {
  const [u, setU] = useState("");
  const [p, setP] = useState("");
  const [err, setErr] = useState("");
  const [busy, setBusy] = useState(false);

  async function submit(e: React.FormEvent) {
    e.preventDefault();
    setBusy(true);
    setErr("");
    try {
      const r = await api.login(u, p);
      setToken(r.token);
      const user = await checkedUser();
      if (user) onLogin(user);
    } catch {
      setErr("로그인 실패 — 아이디/비밀번호를 확인하세요");
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className="app login-wrap">
      <form className="login" onSubmit={submit}>
        <h1>Kubernetes 자동 운영</h1>
        <div className="sub">canggu · 로그인</div>
        <input placeholder="아이디" value={u} onChange={(e) => setU(e.target.value)} autoFocus />
        <input placeholder="비밀번호" type="password" value={p}
          onChange={(e) => setP(e.target.value)} />
        {err && <div className="err">{err}</div>}
        <button className="primary" disabled={busy} type="submit">
          {busy ? "확인 중…" : "로그인"}
        </button>
      </form>
    </div>
  );
}

function AccessPanel(
  { cluster, namespaces, isAdmin }: { cluster: string; namespaces: string[]; isAdmin: boolean },
) {
  const [ns, setNs] = useState("");
  const [role, setRole] = useState("view");
  const [sa, setSa] = useState("");
  const [ttl, setTtl] = useState(3600);
  const [busy, setBusy] = useState(false);
  const [grants, setGrants] = useState<Awaited<ReturnType<typeof api.kubeconfigGrants>>>([]);

  const loadGrants = useCallback(() => {
    api.kubeconfigGrants(cluster).then(setGrants).catch(() => {});
  }, [cluster]);
  useEffect(() => { loadGrants(); }, [loadGrants]);
  useEffect(() => { if (!ns && namespaces.length) setNs(namespaces[0]); }, [namespaces, ns]);

  async function issue() {
    if (!ns) return;
    setBusy(true);
    try {
      const r = await api.issueKubeconfig(cluster, ns, role, sa, ttl);
      const blob = new Blob([r.kubeconfig], { type: "application/yaml" });
      const url = URL.createObjectURL(blob);
      const a = document.createElement("a");
      a.href = url;
      a.download = `canggu-${r.namespace}-${r.role}.kubeconfig`;
      a.click();
      URL.revokeObjectURL(url);
      loadGrants();
    } catch (e) {
      alert("발급 실패: " + e);
    } finally {
      setBusy(false);
    }
  }

  return (
    <Panel title="네임스페이스 접근 발급 (kubeconfig)" wide>
      {isAdmin ? (
        <div className="access-form">
          <label>Namespace
            <select value={ns} onChange={(e) => setNs(e.target.value)}>
              {namespaces.map((n) => <option key={n} value={n}>{n}</option>)}
            </select>
          </label>
          <label>Role
            <select value={role} onChange={(e) => setRole(e.target.value)}>
              <option value="view">view (읽기)</option>
              <option value="edit">edit</option>
              <option value="admin">admin (NS 관리자)</option>
            </select>
          </label>
          <label>SA 이름
            <input value={sa} placeholder={`canggu-${role}`} onChange={(e) => setSa(e.target.value)} />
          </label>
          <label>TTL(초)
            <input type="number" value={ttl} min={600} max={86400}
              onChange={(e) => setTtl(Number(e.target.value))} />
          </label>
          <button className="primary" disabled={busy} onClick={issue}>
            {busy ? "발급 중…" : "발급 & 다운로드"}
          </button>
        </div>
      ) : (
        <div className="stat">발급은 admin 권한이 필요합니다. 아래는 발급 이력입니다.</div>
      )}
      <table>
        <thead>
          <tr><th>시각</th><th>NS</th><th>Role</th><th>SA</th><th>TTL</th><th>발급자</th></tr>
        </thead>
        <tbody>
          {grants.map((g, i) => (
            <tr key={i}>
              <td className="mono">{g.issued_at?.slice(0, 19).replace("T", " ")}</td>
              <td>{g.namespace}</td><td>{g.role}</td><td>{g.sa_name}</td>
              <td className="mono">{g.ttl_seconds}s</td><td>{g.issued_by}</td>
            </tr>
          ))}
        </tbody>
      </table>
    </Panel>
  );
}

function RulesPanel({ isAdmin }: { isAdmin: boolean }) {
  const [rules, setRules] = useState<Awaited<ReturnType<typeof api.rules>>>([]);
  const load = useCallback(() => { api.rules().then(setRules).catch(() => {}); }, []);
  useEffect(() => { load(); }, [load]);

  async function patch(id: string, body: { enabled?: boolean; auto_apply?: string }) {
    try { await api.patchRule(id, body); load(); } catch (e) { alert("변경 실패: " + e); }
  }

  return (
    <Panel title="자동조정 규칙 설정" wide>
      <table>
        <thead>
          <tr><th>규칙</th><th>Risk</th><th>활성</th><th>자동 적용(auto-apply)</th></tr>
        </thead>
        <tbody>
          {rules.map((r) => (
            <tr key={r.id} className={!r.enabled ? "dim-row" : ""}>
              <td>{r.title} <span className="mono" style={{ color: "var(--muted)" }}>({r.id})</span></td>
              <td>{r.risk}</td>
              <td>
                <input type="checkbox" checked={r.enabled} disabled={!isAdmin}
                  onChange={(e) => patch(r.id, { enabled: e.target.checked })} />
              </td>
              <td>
                <select value={r.auto_apply} disabled={!isAdmin}
                  onChange={(e) => patch(r.id, { auto_apply: e.target.value })}>
                  <option value="default">기본({r.default_auto ? "자동" : "수동"})</option>
                  <option value="on">항상 자동</option>
                  <option value="off">항상 수동</option>
                </select>
              </td>
            </tr>
          ))}
        </tbody>
      </table>
      <div className="stat">※ 활성 규칙만 이슈를 생성하고, auto-apply + ACTIVE 모드일 때만 실제 변경됩니다.</div>
    </Panel>
  );
}

const ACTIVE_WARNING = (target: string) =>
  `${target}를 자동조정(ACTIVE)으로 바꿉니다.\n\n` +
  "canggu 가 라이브 리소스를 직접 patch 합니다. GitOps(ArgoCD 등)가 관리하는 리소스는 제외되지만, " +
  "그 밖의 리소스는 원천(git/Helm)과 어긋나는 드리프트가 생깁니다.\n" +
  "설정된 시간이 지나면 자동으로 관찰전용(OBSERVE)으로 돌아갑니다.\n\n계속할까요?";

function fmtLocal(iso: string): string {
  const d = new Date(iso);
  return isNaN(d.getTime()) ? iso : d.toLocaleString();
}

function ModeHistoryPanel({ isAdmin, clusterId }: { isAdmin: boolean; clusterId: string }) {
  const [data, setData] = useState<ModeEvents | null>(null);
  const [err, setErr] = useState("");
  useEffect(() => {
    if (!isAdmin || !clusterId) return;
    api.modeEvents(clusterId).then((d) => { setData(d); setErr(""); }).catch((e) => setErr(String(e)));
  }, [isAdmin, clusterId]);
  if (!isAdmin) return null;
  return (
    <Panel title="모드 변경 이력" wide>
      {err && <div className="err">{err}</div>}
      {data && (
        <>
          <p className="stat">
            ACTIVE 자동 복귀: {data.active_max_seconds > 0 ? `${Math.round(data.active_max_seconds / 60)}분 후` : "꺼짐"}
            {" · "}
            {data.require_personal
              ? `공용 계정(${data.shared_admin})으로는 ACTIVE 전환 불가 — 개인 admin 계정 사용`
              : "공용 계정 ACTIVE 전환 허용"}
          </p>
          {data.active.length > 0 && (
            <p className="err">
              현재 ACTIVE: {data.active.map((a) =>
                `${a.namespace || "클러스터 전체"}${a.active_until ? ` (${fmtLocal(a.active_until)} 복귀)` : ""}`).join(", ")}
            </p>
          )}
          <table>
            <thead><tr><th>시각</th><th>범위</th><th>변경</th><th>변경자</th></tr></thead>
            <tbody>
              {data.events.map((e, i) => (
                <tr key={i}>
                  <td className="mono">{fmtLocal(e.at)}</td>
                  <td>{e.namespace || "클러스터"}</td>
                  <td>{e.old_mode || "-"} → <b>{e.new_mode}</b></td>
                  <td className="mono">{e.changed_by}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </>
      )}
    </Panel>
  );
}

function UsersPanel({ isAdmin, clusterId }: { isAdmin: boolean; clusterId: string }) {
  const [users, setUsers] = useState<Me[]>([]);
  const [u, setU] = useState("");
  const [pw, setPw] = useState("");
  const [role, setRole] = useState("viewer");
  const [scopeType, setScopeType] = useState("cluster");
  const [ns, setNs] = useState("");
  const [busy, setBusy] = useState(false);
  const load = useCallback(() => { api.listUsers().then(setUsers).catch(() => {}); }, []);
  useEffect(() => { if (isAdmin) load(); }, [isAdmin, load]);
  if (!isAdmin) return null;

  async function create() {
    if (!u || !pw) { alert("아이디/비밀번호 입력"); return; }
    const scope_ref = scopeType === "namespace" ? `${clusterId}/${ns}` : clusterId;
    setBusy(true);
    try {
      await api.createUser({ username: u, password: pw, role, scope_type: scopeType, scope_ref });
      setU(""); setPw(""); setNs(""); load();
    } catch (e) { alert("생성 실패: " + e); } finally { setBusy(false); }
  }

  return (
    <Panel title={`웹 사용자 관리 (${users.length})`} wide>
      <div className="access-form">
        <label>아이디<input value={u} onChange={(e) => setU(e.target.value)} /></label>
        <label>비밀번호<input type="password" value={pw} onChange={(e) => setPw(e.target.value)} /></label>
        <label>Role
          <select value={role} onChange={(e) => setRole(e.target.value)}>
            <option value="viewer">viewer</option><option value="admin">admin</option>
          </select>
        </label>
        <label>Scope
          <select value={scopeType} onChange={(e) => setScopeType(e.target.value)}>
            <option value="cluster">이 클러스터 전체</option>
            <option value="namespace">특정 네임스페이스</option>
          </select>
        </label>
        {scopeType === "namespace" && (
          <label>Namespace<input value={ns} placeholder="예: team-a" onChange={(e) => setNs(e.target.value)} /></label>
        )}
        <button className="primary" disabled={busy} onClick={create}>사용자 생성</button>
      </div>
      <table>
        <thead><tr><th>아이디</th><th>Role</th><th>Scope</th><th></th></tr></thead>
        <tbody>
          {users.map((x) => (
            <tr key={x.username}>
              <td>{x.username}</td><td>{x.role}</td>
              <td className="mono">{x.scope_type}{x.scope_ref ? `:${x.scope_ref}` : " (전체)"}</td>
              <td>
                <button onClick={async () => {
                  const npw = prompt(`'${x.username}' 새 비밀번호`);
                  if (!npw) return;
                  try { await api.updateUser(x.username, { password: npw }); alert("변경됨"); }
                  catch (e) { alert("실패: " + e); }
                }}>비번재설정</button>
                <button onClick={async () => {
                  if (!confirm(`'${x.username}' 삭제?`)) return;
                  try { await api.deleteUser(x.username); load(); }
                  catch (e) { alert("삭제 실패: " + e); }
                }}>삭제</button>
              </td>
            </tr>
          ))}
        </tbody>
      </table>
    </Panel>
  );
}

function VeleroPanel(
  { cluster, namespaces, isAdmin }: { cluster: string; namespaces: string[]; isAdmin: boolean },
) {
  const [state, setState] = useState<Awaited<ReturnType<typeof api.velero>> | null>(null);
  const [ns, setNs] = useState("");
  const [cron, setCron] = useState("0 2 * * *");
  const [busy, setBusy] = useState(false);

  const load = useCallback(() => { api.velero(cluster).then(setState).catch(() => setState(null)); }, [cluster]);
  useEffect(() => { load(); const t = setInterval(load, 8000); return () => clearInterval(t); }, [load]);
  useEffect(() => { if (!ns && namespaces.length) setNs(namespaces[0]); }, [namespaces, ns]);

  if (!state) return null;
  if (!state.installed) {
    return <Panel title="백업/복구 (Velero)" wide><div className="empty">이 클러스터에 Velero 가 설치되어 있지 않습니다.</div></Panel>;
  }

  async function backup() {
    setBusy(true);
    try { await api.veleroBackup(cluster, ns); load(); }
    catch (e) { alert("백업 실패: " + e); } finally { setBusy(false); }
  }
  async function restore(name: string) {
    if (!window.confirm(`백업 '${name}' 에서 복구하시겠습니까? 리소스가 덮어써질 수 있습니다.`)) return;
    setBusy(true);
    try { await api.veleroRestore(cluster, name); load(); }
    catch (e) { alert("복구 실패: " + e); } finally { setBusy(false); }
  }
  async function schedule() {
    setBusy(true);
    try { await api.veleroSchedule(cluster, ns, cron); load(); }
    catch (e) { alert("스케줄 생성 실패: " + e); } finally { setBusy(false); }
  }
  async function delSchedule(name: string) {
    if (!window.confirm(`스케줄 '${name}' 삭제?`)) return;
    setBusy(true);
    try { await api.veleroScheduleDelete(cluster, name); load(); }
    catch (e) { alert("삭제 실패: " + e); } finally { setBusy(false); }
  }

  const phaseIcon = (p: string) =>
    p === "Completed" ? "🟢" : p === "Failed" || p === "PartiallyFailed" ? "🔴" : "🟡";

  return (
    <Panel title={`백업/복구 (Velero) · 백업 ${state.backups.length} / 복구 ${state.restores.length}`} wide>
      {isAdmin && (
        <div className="access-form">
          <label>Namespace
            <select value={ns} onChange={(e) => setNs(e.target.value)}>
              {namespaces.map((n) => <option key={n} value={n}>{n}</option>)}
            </select>
          </label>
          <button className="primary" disabled={busy} onClick={backup}>이 NS 백업 생성</button>
        </div>
      )}
      <table>
        <thead>
          <tr><th>상태</th><th>백업</th><th>대상 NS</th><th>생성</th><th>오류/경고</th>{isAdmin && <th></th>}</tr>
        </thead>
        <tbody>
          {state.backups.map((b) => (
            <tr key={b.name}>
              <td>{phaseIcon(b.phase)} {b.phase}</td>
              <td className="mono">{b.name}</td>
              <td>{b.included_namespaces.join(", ") || "(전체)"}</td>
              <td className="mono">{b.created?.slice(0, 19).replace("T", " ")}</td>
              <td>{b.errors > 0 ? `❌${b.errors}` : "0"}/{b.warnings}</td>
              {isAdmin && <td><button disabled={busy || b.phase !== "Completed"}
                onClick={() => restore(b.name)}>복구</button></td>}
            </tr>
          ))}
        </tbody>
      </table>
      <h3 style={{ fontSize: 13, color: "var(--muted)", margin: "14px 0 4px" }}>
        정기 백업 스케줄 ({state.schedules?.length ?? 0})
      </h3>
      {isAdmin && (
        <div className="access-form">
          <label>Namespace
            <select value={ns} onChange={(e) => setNs(e.target.value)}>
              {namespaces.map((n) => <option key={n} value={n}>{n}</option>)}
            </select>
          </label>
          <label>Cron<input value={cron} placeholder="0 2 * * *" onChange={(e) => setCron(e.target.value)} /></label>
          <button className="primary" disabled={busy} onClick={schedule}>스케줄 생성</button>
        </div>
      )}
      <table>
        <thead><tr><th>이름</th><th>Cron</th><th>대상 NS</th><th>일시중지</th><th>마지막</th>{isAdmin && <th></th>}</tr></thead>
        <tbody>
          {(state.schedules ?? []).map((s) => (
            <tr key={s.name}>
              <td className="mono">{s.name}</td><td className="mono">{s.cron}</td>
              <td>{s.included_namespaces.join(", ")}</td>
              <td>{s.paused ? "⏸" : "▶"}</td>
              <td className="mono">{s.last_backup?.slice(0, 19).replace("T", " ")}</td>
              {isAdmin && <td><button disabled={busy} onClick={() => delSchedule(s.name)}>삭제</button></td>}
            </tr>
          ))}
        </tbody>
      </table>
      {state.restores.length > 0 && (
        <>
          <h3 style={{ fontSize: 13, color: "var(--muted)", margin: "12px 0 4px" }}>복구 이력</h3>
          <table>
            <thead><tr><th>상태</th><th>복구</th><th>원본 백업</th><th>생성</th></tr></thead>
            <tbody>
              {state.restores.map((r) => (
                <tr key={r.name}>
                  <td>{phaseIcon(r.phase)} {r.phase}</td>
                  <td className="mono">{r.name}</td><td className="mono">{r.backup_name}</td>
                  <td className="mono">{r.created?.slice(0, 19).replace("T", " ")}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </>
      )}
    </Panel>
  );
}

const STATUS_LABEL = { critical: "위험", warn: "주의", ok: "정상" } as const;

function pct(r: number | null): string {
  return r == null ? "-" : `${Math.round(r * 100)}%`;
}

function OperatingPanel({ data, isAdmin, onApply, onEdit }: {
  data: Operating | null; isAdmin: boolean;
  onApply: (fp: string, dry: boolean) => void;
  onEdit: (w: OpWorkload, c: OpContainer) => void;
}) {
  const [filter, setFilter] = useState<"problem" | "critical" | "all">("problem");
  const [q, setQ] = useState("");
  const [open, setOpen] = useState<string | null>(null);

  const rows = (data?.workloads ?? []).filter((w) =>
    (filter === "all" || (filter === "critical" ? w.status === "critical" : w.status !== "ok"))
    && (!q || `${w.namespace}/${w.kind}/${w.name}`.toLowerCase().includes(q.toLowerCase())),
  );
  const c = data?.counts ?? { ok: 0, warn: 0, critical: 0 };

  return (
    <section className="panel wide operating">
      <h2>Operating · 워크로드 통합 상태</h2>
      <div className="op-bar">
        <button className={filter === "problem" ? "primary" : ""} onClick={() => setFilter("problem")}>
          문제 있음 ({c.critical + c.warn})
        </button>
        <button className={filter === "critical" ? "primary" : ""} onClick={() => setFilter("critical")}>
          위험 ({c.critical})
        </button>
        <button className={filter === "all" ? "primary" : ""} onClick={() => setFilter("all")}>
          전체 ({c.critical + c.warn + c.ok})
        </button>
        <input className="op-search" placeholder="이름/네임스페이스 검색" value={q}
               onChange={(e) => setQ(e.target.value)} />
        <span className="stat">정상 {c.ok} · 주의 {c.warn} · 위험 {c.critical}</span>
      </div>
      <div className="panel-body op-body">
        {!data && <div className="empty">데이터 없음</div>}
        {data && rows.length === 0 && <div className="empty">해당 워크로드 없음</div>}
        {rows.length > 0 && (
          <table>
            <thead>
              <tr>
                <th></th><th>Namespace</th><th>Workload</th><th>Ready</th><th>Nodes</th>
                <th>재기동</th><th>사용량/req 최대</th><th>경고 이벤트</th><th>이슈</th>
              </tr>
            </thead>
            <tbody>
              {rows.map((w) => {
                const key = `${w.namespace}/${w.kind}/${w.name}`;
                const isOpen = open === key;
                return (
                  <Fragment key={key}>
                    <tr className={`op-row st-${w.status}`} onClick={() => setOpen(isOpen ? null : key)}>
                      <td><span className={`st-dot ${w.status}`} title={STATUS_LABEL[w.status]} /></td>
                      <td>{w.namespace}</td>
                      <td>
                        {isOpen ? "▾" : "▸"} {w.kind}/{w.name}
                        {w.partial && <span className="badge" title="agent 가 이 종류의 스펙을 수집하지 않아 Pod 기준으로 추정"> Pod 기준</span>}
                        {w.gitops_manager && <span className="badge gitops" title="GitOps 관리 리소스 — 자동 적용 안 함, git 에서 수정">{w.gitops_manager}</span>}
                      </td>
                      <td className={w.replicas_ready < w.replicas_desired ? "txt-warn" : ""}>
                        {w.replicas_ready}/{w.replicas_desired}
                      </td>
                      <td>{w.distinct_nodes}</td>
                      <td className={w.pods.recent_restarts > 0 ? "txt-warn" : "muted"}
                          title="누적 restartCount (최근 1시간 내 재기동한 Pod 수)">
                        {w.pods.restarts}{w.pods.recent_restarts > 0 && ` (최근 ${w.pods.recent_restarts})`}
                      </td>
                      <td className={(w.max_usage_ratio ?? 0) > 1 ? "txt-warn" : ""}>{pct(w.max_usage_ratio)}</td>
                      <td>{w.event_count || "-"}</td>
                      <td>{w.issues.length || "-"}</td>
                    </tr>
                    {isOpen && (
                      <tr className="op-detail">
                        <td colSpan={9}>
                          <OpDetail w={w} isAdmin={isAdmin} onApply={onApply} onEdit={onEdit} />
                        </td>
                      </tr>
                    )}
                  </Fragment>
                );
              })}
            </tbody>
          </table>
        )}
      </div>
    </section>
  );
}

function OpDetail({ w, isAdmin, onApply, onEdit }: {
  w: OpWorkload; isAdmin: boolean;
  onApply: (fp: string, dry: boolean) => void;
  onEdit: (w: OpWorkload, c: OpContainer) => void;
}) {
  return (
    <div className="op-grid">
      <div>
        <h3>이슈 · 튜닝 제안 ({w.issues.length})</h3>
        {w.issues.length === 0 && <div className="empty">없음</div>}
        {w.issues.map((i) => (
          <div key={i.fingerprint} className={`issue sev-${i.severity}`}>
            <div className="issue-title"><span className={`badge ${i.severity}`}>{i.rule_id}</span> {i.title}</div>
            <div className="issue-detail">{i.detail}</div>
            <div className="issue-foot">
              <span className={`disp ${i.disposition}`}>
                {!i.has_action ? "진단 전용" : i.disposition === "flapping" ? "반복 적용 차단" : i.disposition}
              </span>
              {isAdmin && i.has_action && (
                <>
                  <button onClick={() => onApply(i.fingerprint, true)}>Dry-run</button>
                  <button className="primary" onClick={() => {
                    const warn = w.gitops_manager
                      ? `\n\n주의: ${w.gitops_manager} 가 관리하는 리소스라 적용해도 곧 되돌려집니다. git 매니페스트 수정을 권장합니다.`
                      : "";
                    if (confirm(`${w.kind}/${w.name} 에 '${i.rule_id}' 조치를 실제 적용할까요?${warn}`))
                      onApply(i.fingerprint, false);
                  }}>적용</button>
                </>
              )}
            </div>
          </div>
        ))}
      </div>
      <div>
        <h3>경고 이벤트 ({w.event_count}{w.noise_event_count > 0 && `, 무해 ${w.noise_event_count} 제외`})</h3>
        {w.events.length === 0 && <div className="empty">없음</div>}
        <ul className="feed">
          {w.events.map((e, idx) => (
            <li key={idx} title={e.message} className={e.noise ? "noise" : ""}>
              <span className={`badge ${e.noise ? "" : "warn"}`}>{e.reason}</span>
              {e.noise && <span className="muted"> 무해(상태 판정 제외)</span>} ×{e.count}{" "}
              <span className="mono">{e.object}</span>
              <div className="ev-msg muted">{e.message}</div>
            </li>
          ))}
        </ul>
      </div>
      <div>
        <h3>리소스 (p95 / requests / limits)</h3>
        {w.partial && <div className="empty">이 워크로드 종류는 리소스 스펙을 아직 수집하지 않습니다.</div>}
        {!w.partial && <table>
          <thead><tr><th>Container</th><th>CPU</th><th>Mem</th><th></th></tr></thead>
          <tbody>
            {w.containers.map((c) => (
              <tr key={c.name}>
                <td>{c.name}</td>
                <td className="mono">
                  {c.usage_p95.cpu || "-"} / {c.requests.cpu || "unset"} / {c.limits.cpu || "-"}
                  {c.cpu_ratio != null && <b className={c.cpu_ratio > 1 ? "txt-warn" : ""}> ({pct(c.cpu_ratio)})</b>}
                </td>
                <td className="mono">
                  {c.usage_p95.memory || "-"} / {c.requests.memory || "unset"} / {c.limits.memory || "-"}
                  {c.mem_ratio != null && <b className={c.mem_ratio > 1 ? "txt-warn" : ""}> ({pct(c.mem_ratio)})</b>}
                </td>
                <td>{isAdmin && w.kind !== "DaemonSet" && <button onClick={() => onEdit(w, c)}>편집</button>}</td>
              </tr>
            ))}
          </tbody>
        </table>}
        <h3>문제 Pod ({w.pods.problem_count}/{w.pods.total})</h3>
        {w.pods.problems.length === 0 && <div className="empty">없음</div>}
        {w.pods.problems.map((p) => (
          <div key={p.name} className="mono">
            {p.name} · {p.phase} · 재기동 {p.restarts}{p.recent_restart && " (최근 증가)"}{p.reason && ` · ${p.reason}`}{p.node && ` · ${p.node}`}
          </div>
        ))}
      </div>
    </div>
  );
}

function Panel(props: { title: string; wide?: boolean; children: React.ReactNode }) {
  return (
    <section className={`panel ${props.wide ? "wide" : ""}`}>
      <h2>{props.title}</h2>
      <div className="panel-body">{props.children}</div>
    </section>
  );
}

function summarize(e: LiveEvent): string {
  const keys = ["cluster_id", "namespace", "target", "action", "phase", "mode", "frozen", "issues", "pods", "error", "rule_id", "recent_applies"];
  return keys
    .filter((k) => e[k] !== undefined && e[k] !== "")
    .map((k) => `${k}=${e[k]}`)
    .join(" ");
}
