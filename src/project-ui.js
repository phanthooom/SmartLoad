import {
  ProjectStore,
  formatProjectDate,
  downloadJson,
  sanitizeFilename,
} from './projects.js';

/** Wire project save/load, sidebar toggle, and scene toolbar fixes into UI. */
export function initProjectFeatures(ui) {
  ui.projectStore = new ProjectStore();
  ui.activeProjectId = null;
  ui._skipNextAutoCalc = false;
  ui._applyingProject = false;

  initSceneSidebarToggle(ui);
  initProjectButtons(ui);
  initSceneToolbarFixed(ui);

  window.addEventListener('beforeunload', () => ui.saveCurrentProjectSilent());

  const project = ui.projectStore.ensureDefault();
  ui.applyProject(project, { silent: true });
  ui.renderProjectsTable();
}

function initSceneSidebarToggle(ui) {
  const app = document.getElementById('app');
  const btn = document.getElementById('btn-toggle-scene-sidebar');
  const reopenBtn = document.getElementById('btn-open-scene-sidebar');
  if (!app || !btn) return;

  ui.setSceneSidebarOpen(true);

  btn.addEventListener('click', () => ui.setSceneSidebarOpen(false));
  if (reopenBtn) {
    reopenBtn.addEventListener('click', () => ui.setSceneSidebarOpen(true));
  }
}

function initProjectButtons(ui) {
  const newBtn = document.getElementById('btn-new-project');
  if (newBtn) {
    newBtn.addEventListener('click', () => ui.createNewProject());
  }

  const importBtn = document.getElementById('btn-import-project');
  const importInput = document.getElementById('project-import-input');
  if (importBtn && importInput) {
    importBtn.addEventListener('click', () => importInput.click());
    importInput.addEventListener('change', async (e) => {
      const file = e.target.files?.[0];
      e.target.value = '';
      if (!file) return;
      try {
        ui.saveCurrentProjectSilent();
        const project = ui.projectStore.importFromData(await file.text());
        ui.applyProject(project);
        ui.renderProjectsTable();
        alert(`Проект «${project.name}» импортирован`);
      } catch (err) {
        alert(err.message || 'Не удалось импортировать файл');
      }
    });
  }

  const saveBtn = document.getElementById('btn-scene-save-project');
  if (saveBtn) {
    saveBtn.addEventListener('click', () => {
      const saved = ui.saveCurrentProject();
      if (saved) alert(`Проект «${saved.name}» сохранён`);
    });
  }

  const exportBtn = document.getElementById('btn-export-project');
  if (exportBtn) {
    exportBtn.addEventListener('click', () => ui.exportCurrentProject());
  }
}

function initSceneToolbarFixed(ui) {
  const toolbar = document.querySelector('.scene-toolbar-v2');
  const toolbarBtns = document.querySelectorAll('.toolbar-btn[data-tool="rotate"], .toolbar-btn[data-tool="clone"], .toolbar-btn[data-tool="delete"]');
  toolbarBtns.forEach((btn) => {
    btn.type = 'button';
    btn.addEventListener('click', (e) => {
      e.preventDefault();
      e.stopPropagation();
      const tool = btn.getAttribute('data-tool');
      if (!ui.sceneObj) return;
      if (!ensureCargoSelected(ui)) {
        flashToolbarHint(toolbar, 'Выберите коробку');
        return;
      }
      if (tool === 'delete') {
        ui.sceneObj.deleteSelected();
      } else if (tool === 'clone') {
        const mesh = ui.sceneObj.selectedMesh;
        if (mesh?.userData && ui.sceneObj.onCargoClone) {
          ui.sceneObj._syncCargoUserData(mesh);
          ui.sceneObj.onCargoClone(mesh.userData);
        }
      } else if (tool === 'rotate') {
        ui.sceneObj.rotateSelected90();
        ui.saveCurrentProjectSilent();
      }
    });
  });
}

function ensureCargoSelected(ui) {
  if (ui.sceneObj.selectedMesh?.userData?.w) return true;
  const first = ui.sceneObj.cargoGroup?.children?.find((m) => m.isMesh && m.userData?.w);
  if (first) {
    ui.sceneObj.selectCargoById(first.userData.id, false);
    return true;
  }
  return false;
}

function flashToolbarHint(toolbar, text) {
  if (!toolbar) return;
  let tip = toolbar.querySelector('.toolbar-hint');
  if (!tip) {
    tip = document.createElement('div');
    tip.className = 'toolbar-hint';
    toolbar.appendChild(tip);
  }
  tip.textContent = text;
  tip.classList.add('visible');
  clearTimeout(toolbar._hintTimer);
  toolbar._hintTimer = setTimeout(() => tip.classList.remove('visible'), 1600);
}

export function attachProjectMethods(UIClass) {
  UIClass.prototype.collectSnapshot = function (name) {
    const active = this.projectStore.getById(this.activeProjectId);
    return {
      name: name ?? active?.name ?? 'Мой проект',
      cargoList: this.cargoList,
      projectTransports: this.projectTransports,
      currentContainerKey: this.currentContainerKey,
      placements: this.sceneObj?.getCargoPlacements?.() || [],
    };
  };

  UIClass.prototype.saveCurrentProjectSilent = function () {
    if (!this.activeProjectId || this._applyingProject) return null;
    return this.projectStore.update(this.activeProjectId, this.collectSnapshot());
  };

  UIClass.prototype.saveCurrentProject = function () {
    const saved = this.saveCurrentProjectSilent();
    this.renderProjectsTable();
    return saved;
  };

  UIClass.prototype.createNewProject = function () {
    this.saveCurrentProjectSilent();
    const name = prompt('Название нового проекта:', 'Новый проект');
    if (name === null) return;
    const project = this.projectStore.create({
      name: name.trim() || 'Новый проект',
      cargoList: [],
      projectTransports: [],
      currentContainerKey: null,
      placements: [],
    });
    this.applyProject(project);
    this.renderProjectsTable();
  };

  UIClass.prototype.openProject = function (id) {
    if (!id) return;
    if (id !== this.activeProjectId) {
      this.saveCurrentProjectSilent();
      const project = this.projectStore.getById(id);
      if (!project) return;
      this.applyProject(project);
      this.renderProjectsTable();
    }
    const target =
      this.cargoList.length > 0 && this.currentContainer ? 'view-scene' : 'view-cargo';
    const btn = document.querySelector(`.nav-btn[data-target="${target}"]`);
    if (btn) btn.click();
  };

  UIClass.prototype.renameProject = function (id) {
    const project = this.projectStore.getById(id);
    if (!project) return;
    const name = prompt('Новое название проекта:', project.name);
    if (name === null) return;
    this.projectStore.rename(id, name);
    this.renderProjectsTable();
  };

  UIClass.prototype.deleteProjectById = function (id) {
    const project = this.projectStore.getById(id);
    if (!project) return;
    if (!confirm(`Удалить проект «${project.name}»?`)) return;
    const next = this.projectStore.remove(id);
    this.applyProject(next);
    this.renderProjectsTable();
  };

  UIClass.prototype.exportCurrentProject = function () {
    this.saveCurrentProjectSilent();
    const project = this.projectStore.getById(this.activeProjectId);
    if (!project) return;
    const payload = this.projectStore.toExportPayload(project);
    downloadJson(
      `${sanitizeFilename(project.name)}_${new Date().toISOString().slice(0, 10)}.json`,
      payload
    );
  };

  UIClass.prototype.setSceneSidebarOpen = function (open) {
    const app = document.getElementById('app');
    const btn = document.getElementById('btn-toggle-scene-sidebar');
    const reopenBtn = document.getElementById('btn-open-scene-sidebar');
    if (!app) return;

    if (open) app.classList.remove('sidebar-closed');
    else app.classList.add('sidebar-closed');

    if (btn) {
      btn.setAttribute('aria-expanded', open ? 'true' : 'false');
      btn.title = 'Скрыть панель';
    }
    if (reopenBtn) {
      reopenBtn.hidden = open;
    }

    if (this.sceneObj) {
      this.sceneObj.applySidebarViewOffset(open, false);
      this.sceneObj.requestRender();
      setTimeout(() => {
        this.sceneObj.onWindowResize();
        this.sceneObj.applySidebarViewOffset(open, true);
        this.sceneObj.requestRender();
      }, 320);
    }
  };

  UIClass.prototype.applyProject = function (project, { silent = false } = {}) {
    if (!project) return;
    this._applyingProject = true;
    try {
      this.activeProjectId = project.id;
      this.projectStore.setActiveId(project.id);
      this.cargoList = Array.isArray(project.cargoList)
        ? project.cargoList.map((c) => ({ ...c }))
        : [];
      this.projectTransports = Array.isArray(project.projectTransports)
        ? [...project.projectTransports]
        : [];

      const key = project.currentContainerKey;
      if (key && this.containerTypes[key]) {
        this.currentContainerKey = key;
        this.currentContainer = { ...this.containerTypes[key] };
      } else if (this.projectTransports.length > 0 && this.containerTypes[this.projectTransports[0]]) {
        this.currentContainerKey = this.projectTransports[0];
        this.currentContainer = { ...this.containerTypes[this.currentContainerKey] };
      } else {
        this.currentContainerKey = null;
        this.currentContainer = null;
      }

      this.renderTable();
      if (this._refreshTransportUI) this._refreshTransportUI();

      if (this.currentContainer) {
        this.sceneObj.createContainer(
          this.currentContainer.w,
          this.currentContainer.h,
          this.currentContainer.l,
          this.currentContainerKey,
          this.currentContainer.type
        );
      } else {
        this.sceneObj.createContainer(0, 0, 0, '');
      }

      const placements = Array.isArray(project.placements) ? project.placements : [];
      if (placements.length > 0) {
        const packed = placements
          .filter((p) => !p.isStaged)
          .map((p) => ({ ...p, packed: true, isStaged: false, isManual: !!p.isManual }));
        const staged = placements
          .filter((p) => p.isStaged)
          .map((p) => ({ ...p, isStaged: true, packed: false, isManual: false }));
        this.sceneObj.drawCargo(packed, [], staged);
        this._skipNextAutoCalc = true;
      } else {
        this.sceneObj.drawCargo([], [], []);
        this._skipNextAutoCalc = false;
      }
    } finally {
      this._applyingProject = false;
    }
    if (!silent) {
      // user stays on current tab
    }
  };

  UIClass.prototype.onSceneViewShown = function () {
    if (this._skipNextAutoCalc) {
      this._skipNextAutoCalc = false;
      return;
    }
    const hasMeshes = this.sceneObj?.cargoGroup?.children?.some((m) => m.isMesh && m.userData?.w);
    if (!hasMeshes) this.calculate();
  };

  UIClass.prototype.renderProjectsTable = function () {
    const tbody = document.getElementById('projects-table-body');
    if (!tbody) return;
    tbody.innerHTML = '';
    for (const project of this.projectStore.list()) {
      const tr = document.createElement('tr');
      tr.className = 'project-row' + (project.id === this.activeProjectId ? ' active' : '');
      tr.innerHTML = `
        <td><strong>${escapeHtml(project.name)}</strong>${project.id === this.activeProjectId ? ' <span class="project-badge">текущий</span>' : ''}</td>
        <td>${formatProjectDate(project.updatedAt)}</td>
        <td>
          <div class="project-actions">
            <button type="button" class="btn-primary btn-sm" data-action="open">Открыть</button>
            <button type="button" class="btn-outline btn-sm" data-action="rename">Переименовать</button>
            <button type="button" class="btn-outline btn-sm" data-action="export">Файл</button>
            <button type="button" class="btn-outline btn-sm danger-text" data-action="delete">Удалить</button>
          </div>
        </td>`;
      tr.addEventListener('click', (e) => {
        const btn = e.target.closest('[data-action]');
        if (!btn) { this.openProject(project.id); return; }
        e.stopPropagation();
        const action = btn.getAttribute('data-action');
        if (action === 'open') this.openProject(project.id);
        else if (action === 'rename') this.renameProject(project.id);
        else if (action === 'export') {
          this.saveCurrentProjectSilent();
          const fresh = this.projectStore.getById(project.id);
          if (!fresh) return;
          if (project.id === this.activeProjectId) this.exportCurrentProject();
          else {
            downloadJson(
              `${sanitizeFilename(fresh.name)}_${new Date().toISOString().slice(0, 10)}.json`,
              this.projectStore.toExportPayload(fresh)
            );
          }
        } else if (action === 'delete') this.deleteProjectById(project.id);
      });
      tbody.appendChild(tr);
    }
  };
}

function escapeHtml(str) {
  return String(str ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}
