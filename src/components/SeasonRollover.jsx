import React, { useMemo, useState } from "react";
import { T } from "../theme.js";
import { fmtMoney } from "../lib/format.js";
import { AGE_GROUPS, computeAgeGroup, sortAgeGroups, suggestNextOverride } from "../lib/billing.js";

// ---------------------------------------------------------------------------
// "Start new season" - the yearly rollover (Admin / Chairman only).
//
// Shows what the new season will look like before anything changes:
//   1. Age groups: how many players are in each group now and next season.
//   2. Overrides: players whose group is set by hand, with a suggested new
//      group for each (editable).
//   3. Coaches: who coaches each group next season (editable).
//   4. Fees: each tier's monthly fee for the new season (editable).
//   5. Fixture division mapping: cleared so the first import asks again.
// Nothing is saved until "Yes, start <season>" - then start_new_season()
// (migrations/2026-12-season-rollover.sql) takes a backup and applies it all
// in one go. Balances aren't touched: they carry over as "brought forward".
// ---------------------------------------------------------------------------

const BAND_CHANGES = new Set(["U18→Seniors", "Seniors→O40"]);

export function SeasonRolloverModal({ currentSeason, players, tiers, staffList, staffTeams, divisionLabelCount, onClose, onConfirm }) {
  const nextSeason = currentSeason + 1;
  const activePlayers = useMemo(() => players.filter((p) => p.active), [players]);

  // ----- overrides -----
  const overridePlayers = useMemo(
    () => players.filter((p) => String(p.ageGroupOverride || "").trim()).sort((a, b) => a.name.localeCompare(b.name)),
    [players]
  );
  const [overrides, setOverrides] = useState(() => {
    const m = {};
    overridePlayers.forEach((p) => { m[p.id] = suggestNextOverride(p.ageGroupOverride, p.dob, nextSeason); });
    return m;
  });

  const nextGroupFor = (p) => {
    if (p.id in overrides) return overrides[p.id] || computeAgeGroup(p.dob, nextSeason);
    return computeAgeGroup(p.dob, nextSeason);
  };

  // ----- age group summary (active players) -----
  const rows = useMemo(
    () => activePlayers.map((p) => ({
      id: p.id,
      name: p.name,
      now: p.ageGroupOverride || computeAgeGroup(p.dob, currentSeason),
      next: nextGroupFor(p),
    })),
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [activePlayers, overrides, currentSeason, nextSeason]
  );
  const groupCounts = useMemo(() => {
    const now = {};
    const next = {};
    rows.forEach((r) => {
      now[r.now] = (now[r.now] || 0) + 1;
      next[r.next] = (next[r.next] || 0) + 1;
    });
    const groups = sortAgeGroups(Array.from(new Set([...AGE_GROUPS, ...Object.keys(now), ...Object.keys(next)])));
    return groups.map((g) => ({ group: g, now: now[g] || 0, next: next[g] || 0 }));
  }, [rows]);
  const bandMoves = rows.filter((r) => BAND_CHANGES.has(`${r.now}→${r.next}`));
  const [showAllPlayers, setShowAllPlayers] = useState(false);

  // ----- coaches -----
  const [teams, setTeams] = useState(() => (staffTeams || []).map((t) => ({ staffId: t.staffId, ageGroup: t.ageGroup })));
  const [teamsChanged, setTeamsChanged] = useState(false);
  const staffById = useMemo(() => new Map((staffList || []).map((s) => [s.id, s])), [staffList]);
  const coachGroups = useMemo(
    () => sortAgeGroups(Array.from(new Set([...AGE_GROUPS, ...teams.map((t) => t.ageGroup)]))),
    [teams]
  );
  function addCoach(group, staffId) {
    if (!staffId) return;
    setTeams((prev) => (prev.some((t) => t.staffId === staffId && t.ageGroup === group) ? prev : [...prev, { staffId, ageGroup: group }]));
    setTeamsChanged(true);
  }
  function removeCoach(group, staffId) {
    setTeams((prev) => prev.filter((t) => !(t.staffId === staffId && t.ageGroup === group)));
    setTeamsChanged(true);
  }

  // ----- fees -----
  const [fees, setFees] = useState(() => {
    const m = {};
    (tiers || []).forEach((t) => { m[t.id] = String(t.monthlyFee ?? 0); });
    return m;
  });

  // ----- divisions -----
  const [clearDivisions, setClearDivisions] = useState(true);

  // ----- confirm -----
  const [confirming, setConfirming] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [done, setDone] = useState(null);

  const feesValid = Object.values(fees).every((v) => v !== "" && Number(v) >= 0 && Number.isFinite(Number(v)));

  async function handleStart() {
    setBusy(true);
    setError("");
    const changedOverrides = overridePlayers
      .filter((p) => (overrides[p.id] || "") !== String(p.ageGroupOverride || "").trim())
      .map((p) => ({ player_id: p.id, age_group_override: overrides[p.id] || "" }));
    const tierFees = {};
    Object.entries(fees).forEach(([id, v]) => { tierFees[id] = Number(v) || 0; });
    const result = await onConfirm({
      season: nextSeason,
      tierFees,
      overrides: changedOverrides,
      staffTeams: teamsChanged ? teams.map((t) => ({ staff_id: t.staffId, age_group: t.ageGroup })) : null,
      clearDivisionLabels: clearDivisions,
    });
    setBusy(false);
    if (result?.error) {
      setError(result.error);
      setConfirming(false);
    } else {
      setDone(result?.data || {});
    }
  }

  if (done) {
    return (
      <div className="gfc-modal-backdrop">
        <div className="gfc-modal" style={{ maxWidth: 520 }}>
          <div className="gfc-modal-head">
            <div className="gfc-modal-title gfc-display">{nextSeason} season started</div>
          </div>
          <div style={{ fontSize: 13.5, lineHeight: 1.6 }}>
            Everyone is now in their {nextSeason} age group, and {nextSeason} fees apply from January.
            Earlier balances are carried over as "brought forward".
            <ul style={{ margin: "10px 0 0", paddingLeft: 18 }}>
              <li>Backup taken first. You'll find it in the Backups tab if you ever need to go back.</li>
              <li>{done.overrides_changed || 0} age-group override{done.overrides_changed === 1 ? "" : "s"} updated.</li>
              {teamsChanged && <li>Coach assignments saved.</li>}
              {clearDivisions && <li>Fixture division mapping cleared. The first {nextSeason} import will ask you to map divisions again.</li>}
            </ul>
          </div>
          <div className="gfc-modal-actions">
            <button className="gfc-btn gfc-btn-primary" onClick={onClose}>Done</button>
          </div>
        </div>
      </div>
    );
  }

  const section = { padding: 16, marginBottom: 14 };
  const help = { fontSize: 12, color: T.inkSoft, marginBottom: 10 };

  return (
    <div className="gfc-modal-backdrop" onClick={busy ? undefined : onClose}>
      <div className="gfc-modal" style={{ maxWidth: 880, maxHeight: "92vh", overflowY: "auto" }} onClick={(e) => e.stopPropagation()}>
        <div className="gfc-modal-head">
          <div>
            <div className="gfc-modal-title gfc-display">Start the {nextSeason} season</div>
            <div style={{ fontSize: 12, color: T.inkSoft }}>
              Check everything below. Nothing changes until you confirm at the bottom.
            </div>
          </div>
          <button className="gfc-modal-close" onClick={onClose} disabled={busy}>×</button>
        </div>

        {/* 1. AGE GROUPS */}
        <div className="gfc-panel" style={section}>
          <div className="gfc-panel-title" style={{ marginBottom: 6 }}>1. Age groups</div>
          <div style={help}>
            Groups go by each player's age on 31 August {nextSeason}. Active players only.
          </div>
          <div className="gfc-scroll-wrap">
            <table className="gfc-table">
              <thead>
                <tr>
                  <th>Group</th>
                  {groupCounts.map((g) => <th key={g.group} style={{ textAlign: "center" }}>{g.group}</th>)}
                </tr>
              </thead>
              <tbody>
                <tr>
                  <td style={{ fontWeight: 600 }}>{currentSeason}</td>
                  {groupCounts.map((g) => <td key={g.group} className="gfc-mono" style={{ textAlign: "center" }}>{g.now}</td>)}
                </tr>
                <tr>
                  <td style={{ fontWeight: 700 }}>{nextSeason}</td>
                  {groupCounts.map((g) => <td key={g.group} className="gfc-mono" style={{ textAlign: "center", fontWeight: 700 }}>{g.next}</td>)}
                </tr>
              </tbody>
            </table>
          </div>
          {bandMoves.length > 0 && (
            <div style={{ marginTop: 12, fontSize: 12.5 }}>
              <strong>Moving up to Seniors or O40:</strong>{" "}
              {bandMoves.map((r) => `${r.name} (${r.now} → ${r.next})`).join(", ")}
            </div>
          )}
          <button type="button" className="gfc-btn gfc-btn-ghost gfc-btn-sm" style={{ marginTop: 10 }} onClick={() => setShowAllPlayers((v) => !v)}>
            {showAllPlayers ? "Hide players" : `Show all ${rows.length} players`}
          </button>
          {showAllPlayers && (
            <div className="gfc-checklist" style={{ maxHeight: 260, marginTop: 8 }}>
              {[...rows].sort((a, b) => a.name.localeCompare(b.name)).map((r) => (
                <div key={r.id} className="gfc-checklist-row">
                  <div>{r.name}</div>
                  <div style={{ fontSize: 12.5 }}>
                    <span className="gfc-agepill">{r.now}</span> → <span className="gfc-agepill">{r.next}</span>
                  </div>
                </div>
              ))}
            </div>
          )}
        </div>

        {/* 2. OVERRIDES */}
        <div className="gfc-panel" style={section}>
          <div className="gfc-panel-title" style={{ marginBottom: 6 }}>2. Players with a set age group</div>
          {overridePlayers.length === 0 ? (
            <div style={help}>No players have their age group set by hand.</div>
          ) : (
            <>
              <div style={help}>
                These players have their age group set by hand. Each one is moved up a year, keeping the same gap from their real group.
                Where their real group catches up, the override is cleared. Change any of them before you confirm.
              </div>
              <div className="gfc-scroll-wrap">
                <table className="gfc-table">
                  <thead>
                    <tr><th>Player</th><th>{currentSeason}</th><th>Real group {nextSeason}</th><th>{nextSeason}</th></tr>
                  </thead>
                  <tbody>
                    {overridePlayers.map((p) => {
                      const real = computeAgeGroup(p.dob, nextSeason);
                      const value = overrides[p.id] || "";
                      const options = Array.from(new Set([...AGE_GROUPS, String(p.ageGroupOverride).trim(), value].filter(Boolean)));
                      return (
                        <tr key={p.id}>
                          <td style={{ fontWeight: 600 }}>{p.name}{!p.active && <span style={{ color: T.inkSoft, fontWeight: 400 }}> (inactive)</span>}</td>
                          <td><span className="gfc-agepill">{p.ageGroupOverride}</span></td>
                          <td>{real}</td>
                          <td>
                            <select className="gfc-select" value={value} onChange={(e) => setOverrides((m) => ({ ...m, [p.id]: e.target.value }))}>
                              <option value="">No override ({real})</option>
                              {sortAgeGroups(options).map((g) => <option key={g} value={g}>{g}</option>)}
                            </select>
                          </td>
                        </tr>
                      );
                    })}
                  </tbody>
                </table>
              </div>
            </>
          )}
        </div>

        {/* 3. COACHES */}
        <div className="gfc-panel" style={section}>
          <div className="gfc-panel-title" style={{ marginBottom: 6 }}>3. Coaches</div>
          <div style={help}>
            Coaches stay with their group unless you change it here. A coach only sees the players and notices for the groups they're on.
          </div>
          {(staffList || []).length === 0 ? (
            <div style={help}>Staff list couldn't be loaded, so coach assignments will be left as they are.</div>
          ) : (
            <div className="gfc-checklist" style={{ maxHeight: "none" }}>
              {coachGroups.map((g) => {
                const assigned = teams.filter((t) => t.ageGroup === g);
                const available = (staffList || []).filter((s) => !assigned.some((t) => t.staffId === s.id));
                return (
                  <div key={g} className="gfc-checklist-row" style={{ alignItems: "center" }}>
                    <div style={{ display: "flex", alignItems: "center", gap: 10, flexWrap: "wrap" }}>
                      <span className="gfc-agepill" style={{ minWidth: 56, textAlign: "center" }}>{g}</span>
                      {assigned.length === 0 && <span style={{ fontSize: 12, color: T.inkSoft }}>No coach</span>}
                      {assigned.map((t) => (
                        <span key={t.staffId} style={{ display: "inline-flex", alignItems: "center", gap: 6, background: T.paperDim, borderRadius: 999, padding: "3px 4px 3px 10px", fontSize: 12 }}>
                          {staffById.get(t.staffId)?.email || "Unknown staff"}
                          <button type="button" className="gfc-btn gfc-btn-ghost gfc-btn-sm" style={{ padding: "0 6px", minHeight: 0 }} onClick={() => removeCoach(g, t.staffId)} aria-label="Remove coach">×</button>
                        </span>
                      ))}
                    </div>
                    <select className="gfc-select" style={{ maxWidth: 220 }} value="" onChange={(e) => addCoach(g, e.target.value)}>
                      <option value="">+ Add coach…</option>
                      {available.map((s) => <option key={s.id} value={s.id}>{s.email}{s.role && s.role !== "coach" ? ` (${s.role})` : ""}</option>)}
                    </select>
                  </div>
                );
              })}
            </div>
          )}
        </div>

        {/* 4. FEES */}
        <div className="gfc-panel" style={section}>
          <div className="gfc-panel-title" style={{ marginBottom: 6 }}>4. Monthly fees for {nextSeason}</div>
          <div style={help}>
            Filled in with the current fees. {currentSeason} and earlier stay billed at their own fees whatever you set here.
          </div>
          {(tiers || []).length === 0 ? (
            <div style={help}>No subscription tiers set up.</div>
          ) : (
            <table className="gfc-table">
              <thead><tr><th>Tier</th><th>{currentSeason}</th><th>{nextSeason} (R / month)</th></tr></thead>
              <tbody>
                {tiers.map((t) => (
                  <tr key={t.id}>
                    <td style={{ fontWeight: 600 }}>{t.name}</td>
                    <td className="gfc-mono">{fmtMoney(t.monthlyFee)}</td>
                    <td>
                      <input type="number" min="0" step="any" className="gfc-input" style={{ maxWidth: 140 }}
                        value={fees[t.id] ?? ""} onChange={(e) => setFees((m) => ({ ...m, [t.id]: e.target.value }))} />
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          )}
        </div>

        {/* 5. DIVISIONS */}
        <div className="gfc-panel" style={section}>
          <div className="gfc-panel-title" style={{ marginBottom: 6 }}>5. Fixture divisions</div>
          <label style={{ display: "flex", gap: 10, alignItems: "flex-start", fontSize: 13, cursor: "pointer" }}>
            <input type="checkbox" checked={clearDivisions} onChange={(e) => setClearDivisions(e.target.checked)} style={{ marginTop: 3 }} />
            <span>
              Clear the division → age group mapping ({divisionLabelCount} saved), so the first {nextSeason} fixtures import asks you to map the new divisions.
              Fixtures and Matchday entries already loaded are not touched.
            </span>
          </label>
        </div>

        <div style={{ background: T.greenSoft, borderRadius: 10, padding: "10px 14px", fontSize: 12.5, marginBottom: 12 }}>
          <strong>Balances:</strong> nothing is written off or reset. What each player owes today becomes their
          "brought forward from {currentSeason}", shown separately from the {nextSeason} fees. Payments from today on count towards {nextSeason}.
          A backup is taken automatically before anything changes.
        </div>

        {error && <div style={{ fontSize: 12.5, color: T.danger, fontWeight: 600, marginBottom: 10 }}>{error}</div>}
        {!feesValid && <div style={{ fontSize: 12.5, color: T.danger, fontWeight: 600, marginBottom: 10 }}>Enter a fee (0 or more) for every tier.</div>}

        <div className="gfc-modal-actions">
          {!confirming ? (
            <>
              <button type="button" className="gfc-btn gfc-btn-ghost" onClick={onClose}>Cancel</button>
              <button type="button" className="gfc-btn gfc-btn-primary" disabled={!feesValid} onClick={() => setConfirming(true)}>
                Start {nextSeason} season…
              </button>
            </>
          ) : (
            <>
              <span style={{ marginRight: "auto", fontSize: 12.5, color: T.ink }}>
                Everyone moves to their {nextSeason} group straight away. Sure?
              </span>
              <button type="button" className="gfc-btn gfc-btn-ghost" onClick={() => setConfirming(false)} disabled={busy}>Back</button>
              <button type="button" className="gfc-btn gfc-btn-primary" onClick={handleStart} disabled={busy}>
                {busy ? "Starting…" : `Yes, start ${nextSeason}`}
              </button>
            </>
          )}
        </div>
      </div>
    </div>
  );
}
