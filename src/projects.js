const STORAGE_KEY = 'smartload_projects';
const ACTIVE_KEY = 'smartload_active_project';
const SCHEMA_VERSION = 1;

function nowIso() {
  return new Date().toISOString();
}

function uid() {
  return `p_${Date.now()}_${Math.random().toString(36).slice(2, 9)}`;
}

function safeParse(raw, fallback) {
  try {
    return JSON.parse(raw);
  } catch {
    return fallback;
  }
}

/** Snapshot of app state that belongs to a project. */
export function buildProjectSnapshot({
  name,
  cargoList,
  projectTransports,
  currentContainerKey,
  placements,
}) {
  return {
    version: SCHEMA_VERSION,
    name: (name || 'Новый проект').trim() || 'Новый проект',
    cargoList: Array.isArray(cargoList)
      ? cargoList.map((c) => ({
          id: String(c.id),
          name: c.name,
          qty: Number(c.qty) || 0,
          l: Number(c.l) || 0,
          w: Number(c.w) || 0,
          h: Number(c.h) || 0,
          weight: Number(c.weight) || 0,
          rotatable: !!c.rotatable,
          color: c.color || '#4ade80',
          shape: c.shape || 'box',
          segments: Number(c.segments) || 16,
          diameter: c.diameter != null ? Number(c.diameter) : undefined,
        }))
      : [],
    projectTransports: Array.isArray(projectTransports)
      ? projectTransports.filter((k) => typeof k === 'string')
      : [],
    currentContainerKey: currentContainerKey || null,
    placements: Array.isArray(placements)
      ? placements.map((p) => ({
          id: String(p.id),
          name: p.name,
          w: Number(p.w) || 0,
          h: Number(p.h) || 0,
          l: Number(p.l) || 0,
          weight: Number(p.weight) || 0,
          rotatable: !!p.rotatable,
          color: p.color || '#4ade80',
          shape: p.shape || 'box',
          segments: Number(p.segments) || 16,
          diameter: p.diameter != null ? Number(p.diameter) : undefined,
          showEdges: !!p.showEdges,
          x: Number(p.x) || 0,
          y: Number(p.y) || 0,
          z: Number(p.z) || 0,
          isStaged: !!p.isStaged,
          isManual: !!p.isManual,
          packed: !!p.packed,
        }))
      : [],
  };
}

export class ProjectStore {
  list() {
    const data = safeParse(localStorage.getItem(STORAGE_KEY), []);
    return Array.isArray(data) ? data : [];
  }

  _write(list) {
    try {
      localStorage.setItem(STORAGE_KEY, JSON.stringify(list));
      return true;
    } catch (e) {
      console.error('Не удалось сохранить проекты в localStorage:', e);
      return false;
    }
  }

  getActiveId() {
    return localStorage.getItem(ACTIVE_KEY);
  }

  setActiveId(id) {
    if (id) localStorage.setItem(ACTIVE_KEY, id);
    else localStorage.removeItem(ACTIVE_KEY);
  }

  getById(id) {
    return this.list().find((p) => p.id === id) || null;
  }

  getActive() {
    const id = this.getActiveId();
    if (!id) return null;
    return this.getById(id);
  }

  create(snapshot) {
    const stamp = nowIso();
    const project = {
      id: uid(),
      createdAt: stamp,
      updatedAt: stamp,
      ...buildProjectSnapshot(snapshot),
    };
    const list = this.list();
    list.unshift(project);
    this._write(list);
    this.setActiveId(project.id);
    return project;
  }

  /** Create empty project or ensure at least one exists. */
  ensureDefault() {
    const list = this.list();
    if (list.length > 0) {
      const active = this.getActive();
      if (!active) this.setActiveId(list[0].id);
      return this.getActive() || list[0];
    }
    return this.create({
      name: 'Мой проект',
      cargoList: [],
      projectTransports: [],
      currentContainerKey: null,
      placements: [],
    });
  }

  update(id, snapshot) {
    const list = this.list();
    const idx = list.findIndex((p) => p.id === id);
    if (idx < 0) return null;
    const prev = list[idx];
    const next = {
      ...prev,
      ...buildProjectSnapshot({ ...snapshot, name: snapshot.name ?? prev.name }),
      id: prev.id,
      createdAt: prev.createdAt,
      updatedAt: nowIso(),
    };
    list[idx] = next;
    this._write(list);
    return next;
  }

  rename(id, name) {
    const clean = (name || '').trim();
    if (!clean) return null;
    const list = this.list();
    const idx = list.findIndex((p) => p.id === id);
    if (idx < 0) return null;
    list[idx] = { ...list[idx], name: clean, updatedAt: nowIso() };
    this._write(list);
    return list[idx];
  }

  remove(id) {
    let list = this.list().filter((p) => p.id !== id);
    this._write(list);
    if (this.getActiveId() === id) {
      this.setActiveId(list[0]?.id || null);
    }
    if (list.length === 0) {
      return this.ensureDefault();
    }
    return this.getActive() || list[0];
  }

  /** Import project from exported JSON (file or object). */
  importFromData(data) {
    const raw = typeof data === 'string' ? safeParse(data, null) : data;
    if (!raw || typeof raw !== 'object') {
      throw new Error('Некорректный файл проекта');
    }
    const snapshot = buildProjectSnapshot({
      name: raw.name || 'Импортированный проект',
      cargoList: raw.cargoList,
      projectTransports: raw.projectTransports,
      currentContainerKey: raw.currentContainerKey,
      placements: raw.placements,
    });
    return this.create(snapshot);
  }

  toExportPayload(project) {
    return {
      version: SCHEMA_VERSION,
      exportedAt: nowIso(),
      name: project.name,
      cargoList: project.cargoList,
      projectTransports: project.projectTransports,
      currentContainerKey: project.currentContainerKey,
      placements: project.placements,
    };
  }
}

export function formatProjectDate(iso) {
  if (!iso) return '—';
  try {
    return new Date(iso).toLocaleString('ru-RU', {
      day: '2-digit',
      month: '2-digit',
      year: 'numeric',
      hour: '2-digit',
      minute: '2-digit',
    });
  } catch {
    return iso;
  }
}

export function downloadJson(filename, payload) {
  const blob = new Blob([JSON.stringify(payload, null, 2)], {
    type: 'application/json',
  });
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = filename;
  a.click();
  URL.revokeObjectURL(url);
}

export function sanitizeFilename(name) {
  return String(name || 'project')
    .replace(/[<>:"/\\|?*\x00-\x1F]/g, '_')
    .trim()
    .slice(0, 80) || 'project';
}
