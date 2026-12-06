import { useCallback, useMemo, useState } from "react";
import useHistory from "./useHistory.js";
import useAutosaveRecovery from "./useAutosaveRecovery.js";
import {
  newFixture,
  newPosition,
  newRevision,
  newCommentPin,
  newSystem,
  addPosition,
  addFixture,
  addFixtureProfile,
  addRevision,
  addCommentPin,
  addSystem,
  removeSystem,
  systemFixtureIds,
  attachRevisionSnapshot,
  activateRevision,
  updateOscBridge,
  updateLabelSettings,
  updateDmxOutputSettings,
  updateShowName,
  updateProjectMetadata,
  updateFixture,
  updateCommentPin,
  removeFixture,
  removeCommentPin,
  renumberPosition,
  updateVenue,
  updatePosition,
  removePosition,
  fixturesOnPosition
} from "../domain/show.js";
import { feetToMm } from "../domain/units.js";
import { getProfile, normalizeOpenFixtureLibraryProfile } from "../domain/profiles.js";
import { applyPlotStarterPlan } from "../domain/plotStarter.js";
import { saveProjectFile, openProjectFile } from "../serialization.js";
import { invalidDmxRanges, patchConflicts } from "../domain/patch.js";
import { alignFixtures, distributeFixtures } from "../domain/fixtureLayout.js";
import { makeRevisionSnapshot } from "../domain/revisionDiff.js";
import { recordDebugEvent } from "../debugEvents.js";

function clamp(value, min, max) {
  return Math.max(min, Math.min(value, max));
}

function nextFixtureX(doc, positionId) {
  const position = doc.positions[positionId];
  if (!position) return 0;
  const marginMm = feetToMm(2);
  const spacingMm = feetToMm(3);
  const minX = -position.lengthMm / 2 + marginMm;
  const maxX = position.lengthMm / 2 - marginMm;
  const nextX = minX + fixturesOnPosition(doc, positionId).length * spacingMm;
  return Math.round(clamp(nextX, minX, maxX));
}

export default function useShowDoc(seedShow) {
  const [doc, setDoc] = useState(seedShow);
  const [selectedFixtureId, setSelectedFixtureId] = useState(null);
  const [selectedFixtureIds, setSelectedFixtureIds] = useState([]);
  const [selectedPositionId, setSelectedPositionId] = useState(null);
  const [selectedCommentPinId, setSelectedCommentPinId] = useState(null);
  // "clean" means the seed or loaded document has not been edited yet, so
  // the UI does not claim unsaved changes before the user has made any.
  const [saveStatus, setSaveStatus] = useState({
    state: "clean",
    lastSavedAt: null,
    mode: null,
    error: null,
  });

  const history = useHistory(setDoc);
  const recovery = useAutosaveRecovery(doc);

  const markUnsaved = useCallback(() => {
    setSaveStatus(current => (
      current.state === "unsaved"
        ? current
        : { ...current, state: "unsaved", error: null }
    ));
    recordDebugEvent("doc:dirty");
  }, []);

  const commit = useCallback((next) => {
    history.push(doc, next);
    setDoc(next);
    markUnsaved();
  }, [doc, history, markUnsaved]);

  const historyActions = useMemo(() => ({
    ...history,
    undo: () => {
      const changed = history.undo();
      if (changed) markUnsaved();
      return changed;
    },
    redo: () => {
      const changed = history.redo();
      if (changed) markUnsaved();
      return changed;
    },
  }), [history, markUnsaved]);

  const onMoveFixture = useCallback((fixtureId, positionId, xMm) => {
    // Drag ticks bypass history so fixture movement stays responsive.
    setDoc(prev => renumberPosition(updateFixture(prev, fixtureId, { xMm }), positionId));
    markUnsaved();
  }, [markUnsaved]);

  /**
   * Discrete fixture move (keyboard nudge, Home/End). Unlike a drag tick this is
   * a single deliberate action, so it records an undo entry — otherwise Ctrl+Z
   * after a nudge would undo an older unrelated edit and leave the unit moved.
   */
  const onNudgeFixture = useCallback((fixtureId, positionId, xMm) => {
    const next = updateFixture(doc, fixtureId, { xMm });
    commit(positionId == null ? next : renumberPosition(next, positionId));
  }, [doc, commit]);

  const onClearFixtureSelection = useCallback(() => {
    setSelectedFixtureId(null);
    setSelectedFixtureIds([]);
  }, []);

  const onSelectFixture = useCallback((id, options = {}) => {
    const fixture = doc.fixtures[id];
    if (!fixture) return;
    setSelectedCommentPinId(null);

    if (!options.additive) {
      setSelectedFixtureId(id);
      setSelectedFixtureIds([id]);
      setSelectedPositionId(fixture.positionId);
      return;
    }

    setSelectedFixtureIds(current => {
      const exists = current.includes(id);
      const next = exists ? current.filter(fixtureId => fixtureId !== id) : [...current, id];
      const nextPrimaryId = exists
        ? selectedFixtureId === id ? next[0] ?? null : selectedFixtureId
        : id;
      setSelectedFixtureId(nextPrimaryId);
      setSelectedPositionId(nextPrimaryId ? doc.fixtures[nextPrimaryId]?.positionId ?? null : null);
      return next;
    });
  }, [doc.fixtures, selectedFixtureId]);

  /** Bulk selection (marquee, palette Shift+Enter, systems). */
  const onSelectFixtures = useCallback((ids, { additive = false } = {}) => {
    const valid = ids.filter(id => doc.fixtures[id]);
    if (valid.length === 0) {
      if (!additive) onClearFixtureSelection();
      return;
    }
    setSelectedCommentPinId(null);
    setSelectedFixtureIds(current => {
      const merged = additive ? [...current] : [];
      for (const id of valid) if (!merged.includes(id)) merged.push(id);
      const primary = merged[merged.length - 1] ?? null;
      setSelectedFixtureId(primary);
      setSelectedPositionId(primary ? doc.fixtures[primary]?.positionId ?? null : null);
      return merged;
    });
  }, [doc.fixtures, onClearFixtureSelection]);

  const onSaveSystem = useCallback((name) => {
    if (selectedFixtureIds.length === 0) return null;
    const system = newSystem({ name, fixtureIds: selectedFixtureIds });
    commit(addSystem(doc, system));
    return system.id;
  }, [doc, commit, selectedFixtureIds]);

  const onSelectSystem = useCallback((systemId) => {
    onSelectFixtures(systemFixtureIds(doc, systemId));
  }, [doc, onSelectFixtures]);

  const onDeleteSystem = useCallback((systemId) => {
    commit(removeSystem(doc, systemId));
  }, [doc, commit]);

  const onSelectPosition = useCallback((id) => {
    setSelectedPositionId(id);
    setSelectedCommentPinId(null);
    onClearFixtureSelection();
  }, [onClearFixtureSelection]);

  const onSelectCommentPin = useCallback((id) => {
    if (!doc.commentPins?.[id]) return;
    setSelectedCommentPinId(id);
    setSelectedPositionId(null);
    onClearFixtureSelection();
  }, [doc.commentPins, onClearFixtureSelection]);

  const onAddPosition = useCallback(() => {
    const n = doc.positionOrder.length + 1;
    const position = newPosition({
      name: `POSITION ${n}`,
      kind: "pipe",
      yMm: feetToMm(-6 - doc.positionOrder.length * 3),
      lengthMm: Math.max(feetToMm(8), doc.venue.stageWidthMm - feetToMm(8)),
      trimMm: feetToMm(22)
    });
    commit(addPosition(doc, position));
    setSelectedPositionId(position.id);
    setSelectedCommentPinId(null);
    onClearFixtureSelection();
  }, [doc, commit, onClearFixtureSelection]);

  const onAddFixture = useCallback((positionId, profileId) => {
    const position = doc.positions[positionId];
    const profile = getProfile(profileId, doc.fixtureProfiles);
    if (!position || !profile) return null;

    const fixture = newFixture({
      positionId,
      profileId,
      xMm: nextFixtureX(doc, positionId),
    });

    commit(addFixture(doc, fixture));
    setSelectedPositionId(positionId);
    setSelectedFixtureId(fixture.id);
    setSelectedFixtureIds([fixture.id]);
    setSelectedCommentPinId(null);
    return fixture.id;
  }, [doc, commit]);

  const onImportOpenFixtureLibraryProfile = useCallback((oflFixture, options = {}) => {
    try {
      const profile = normalizeOpenFixtureLibraryProfile(oflFixture, options);
      commit(addFixtureProfile(doc, profile));
      return { ok: true, profile };
    } catch (error) {
      return { ok: false, error };
    }
  }, [doc, commit]);

  const onVenueChange = useCallback((patch) => {
    commit(updateVenue(doc, patch));
  }, [doc, commit]);

  const onShowNameChange = useCallback((name) => {
    commit(updateShowName(doc, name));
  }, [doc, commit]);

  const onProjectMetadataChange = useCallback((patch) => {
    commit(updateProjectMetadata(doc, patch));
  }, [doc, commit]);

  const onOscBridgeChange = useCallback((patch) => {
    commit(updateOscBridge(doc, patch));
  }, [doc, commit]);

  const onLabelSettingsChange = useCallback((patch) => {
    commit(updateLabelSettings(doc, patch));
  }, [doc, commit]);

  const onDmxOutputChange = useCallback((patch) => {
    commit(updateDmxOutputSettings(doc, patch));
  }, [doc, commit]);

  const onAddRevision = useCallback(({ name, note }) => {
    const revision = newRevision({ name, note });
    // Snapshot the rig as it stands at issue time so later edits can be
    // diffed against this revision ("what changed since Rev B").
    const withRevision = addRevision(doc, revision);
    commit(attachRevisionSnapshot(withRevision, revision.id, makeRevisionSnapshot(doc)));
    return revision.id;
  }, [doc, commit]);

  const onActivateRevision = useCallback((revisionId) => {
    commit(activateRevision(doc, revisionId));
  }, [doc, commit]);

  const onPositionChange = useCallback((id, patch) => {
    commit(updatePosition(doc, id, patch));
  }, [doc, commit]);

  const onFixtureChange = useCallback((id, patch) => {
    const current = doc.fixtures[id];
    const next = updateFixture(doc, id, patch);
    const positionId = patch.positionId ?? current?.positionId;
    commit(patch.xMm == null || positionId == null ? next : renumberPosition(next, positionId));
  }, [doc, commit]);

  const onAddCommentPin = useCallback((point) => {
    const commentPin = newCommentPin(point);
    commit(addCommentPin(doc, commentPin));
    setSelectedCommentPinId(commentPin.id);
    setSelectedPositionId(null);
    onClearFixtureSelection();
    return commentPin.id;
  }, [doc, commit, onClearFixtureSelection]);

  const onCommentPinChange = useCallback((id, patch) => {
    commit(updateCommentPin(doc, id, patch));
  }, [doc, commit]);

  const onCommentPinDelete = useCallback((id) => {
    commit(removeCommentPin(doc, id));
    setSelectedCommentPinId(current => current === id ? null : current);
  }, [doc, commit]);

  const onSetFixtureFocus = useCallback((id, focus) => {
    commit(updateFixture(doc, id, { focus }));
  }, [doc, commit]);

  const onClearFixtureFocus = useCallback((id) => {
    commit(updateFixture(doc, id, { focus: null }));
  }, [doc, commit]);

  const onAlignSelectedFixtures = useCallback((mode) => {
    const next = alignFixtures(doc, selectedFixtureIds, mode);
    if (next !== doc) commit(next);
  }, [doc, commit, selectedFixtureIds]);

  const onDistributeSelectedFixtures = useCallback(() => {
    const next = distributeFixtures(doc, selectedFixtureIds);
    if (next !== doc) commit(next);
  }, [doc, commit, selectedFixtureIds]);

  const onFixtureDelete = useCallback((id) => {
    commit(removeFixture(doc, id));
    const nextSelectedIds = selectedFixtureIds.filter(fixtureId => fixtureId !== id && doc.fixtures[fixtureId]);
    const nextPrimaryId = selectedFixtureId === id ? nextSelectedIds[0] ?? null : selectedFixtureId;
    setSelectedFixtureIds(nextSelectedIds);
    setSelectedFixtureId(nextPrimaryId);
    setSelectedPositionId(nextPrimaryId ? doc.fixtures[nextPrimaryId]?.positionId ?? null : null);
  }, [doc, commit, selectedFixtureId, selectedFixtureIds]);

  const onPositionDelete = useCallback((id) => {
    const fixtureCount = fixturesOnPosition(doc, id).length;
    if (fixtureCount > 0 && !window.confirm(`Delete this position and ${fixtureCount} fixtures?`)) return;
    commit(removePosition(doc, id));
    const nextSelectedIds = selectedFixtureIds.filter(fixtureId => doc.fixtures[fixtureId]?.positionId !== id);
    const nextPrimaryId = doc.fixtures[selectedFixtureId]?.positionId === id
      ? nextSelectedIds[0] ?? null
      : selectedFixtureId;
    setSelectedFixtureIds(nextSelectedIds);
    setSelectedFixtureId(nextPrimaryId);
    setSelectedPositionId(nextPrimaryId ? doc.fixtures[nextPrimaryId]?.positionId ?? null : null);
  }, [doc, commit, selectedFixtureId, selectedFixtureIds]);

  const onSave = useCallback(async () => {
    setSaveStatus(current => ({ ...current, state: "saving", error: null }));
    try {
      const r = await saveProjectFile(doc, `${doc.name.replace(/\s+/g, "_")}.plot`);
      if (r.ok) {
        const nextStatus = {
          state: "saved",
          lastSavedAt: Date.now(),
          mode: r.mode,
          error: null,
        };
        setSaveStatus(nextStatus);
        recordDebugEvent("file:saved", { mode: r.mode });
        return r;
      }
      if (r.aborted) {
        setSaveStatus(current => (
          current.state === "clean" ? current : { ...current, state: "unsaved", error: null }
        ));
        return r;
      }
      setSaveStatus(current => ({ ...current, state: "error", error: r.error?.message ?? "Save failed." }));
      return r;
    } catch (error) {
      setSaveStatus(current => ({ ...current, state: "error", error: error?.message ?? String(error) }));
      return { ok: false, error };
    }
  }, [doc]);

  const onOpen = useCallback(async () => {
    try {
      const r = await openProjectFile();
      if (r.ok) {
        commit(r.doc);
        setSaveStatus({ state: "saved", lastSavedAt: Date.now(), mode: "fs", error: null });
        setSelectedPositionId(null);
        setSelectedCommentPinId(null);
        onClearFixtureSelection();
      }
      return r;
    } catch (e) {
      alert("Could not read that file: " + (e?.message || e));
      return { ok: false, error: e };
    }
  }, [commit, onClearFixtureSelection]);

  const onRestoreDraft = useCallback(() => {
    const d = recovery.restoreDraft();
    if (d) { commit(d); setSelectedPositionId(null); setSelectedCommentPinId(null); onClearFixtureSelection(); }
  }, [recovery, commit, onClearFixtureSelection]);

  const onLoadShow = useCallback((nextDoc) => {
    commit(nextDoc);
    setSelectedPositionId(null);
    setSelectedCommentPinId(null);
    onClearFixtureSelection();
  }, [commit, onClearFixtureSelection]);

  const onApplyPlotStarterPlan = useCallback((plan) => {
    const result = applyPlotStarterPlan(doc, plan);
    commit(result.doc);
    setSelectedPositionId(result.addedPositionIds[0] ?? null);
    setSelectedCommentPinId(null);
    onClearFixtureSelection();
    return result;
  }, [doc, commit, onClearFixtureSelection]);

  return {
    doc,
    selectedFixtureId,
    selectedFixtureIds,
    selectedPositionId,
    selectedCommentPinId,
    history: historyActions,
    recovery,
    saveStatus,
    onMoveFixture,
    onNudgeFixture,
    onSelectFixture,
    onSelectFixtures,
    onSaveSystem,
    onSelectSystem,
    onDeleteSystem,
    onSelectPosition,
    onSelectCommentPin,
    onAddPosition,
    onAddFixture,
    onImportOpenFixtureLibraryProfile,
    onVenueChange,
    onShowNameChange,
    onProjectMetadataChange,
    onOscBridgeChange,
    onLabelSettingsChange,
    onDmxOutputChange,
    onAddRevision,
    onActivateRevision,
    onPositionChange,
    onFixtureChange,
    onAddCommentPin,
    onCommentPinChange,
    onCommentPinDelete,
    onSetFixtureFocus,
    onClearFixtureFocus,
    onAlignSelectedFixtures,
    onDistributeSelectedFixtures,
    onClearFixtureSelection,
    onFixtureDelete,
    onPositionDelete,
    onSave,
    onOpen,
    onRestoreDraft,
    onLoadShow,
    onApplyPlotStarterPlan,
    conflicts: [...patchConflicts(doc), ...invalidDmxRanges(doc)],
    totalFixtures: doc.fixtureOrder.length
  };
}
