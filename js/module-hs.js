// ═══════════════════════════════════════════════════════════════
// MODULE: Villa Complex Rounds
// Columns:
//   HSCategories: CategoryKey | Label | QRMatchKeyword | FailTaskCategory | Icon | Active
//     CategoryKey is the internal key used as HSChecklistTemplates.QRTarget
//     (kept that column name for backward compat even though it's now a
//     general category key, not just "which QR target"). QRMatchKeyword
//     is matched case-insensitively against the scanned asset's
//     Category/AssetName/AssetID to figure out which category a scan
//     belongs to. FailTaskCategory is which Daily Ops category an
//     auto-flagged Fail task should land in.
//   HSChecklistTemplates: TemplateID | Name | QRTarget | Frequency | Active
//     QRTarget: a CategoryKey from HSCategories. Frequency: 'Daily'|'Weekly'|'Monthly'|'BiMonthly'|'SixMonthly'
//   HSChecklistItems: ItemID | TemplateID | SeqNo | CheckItem | Requirement |
//     InputType | ShiftApplicability | Active | Unit | FailThreshold | FailDirection
//     InputType: 'PassFail' | 'Text' | 'Dropdown' | 'Numeric'
//     ShiftApplicability (Daily only): '1st' | '2nd' | '3rd' | 'Both' (legacy '2nd3rd' still read)
//     Numeric: if FailThreshold is set, auto-evaluates Pass/Fail against
//     it (FailDirection 'above'/'below'); if blank, just records the
//     value with no pass/fail meaning (e.g. a running-hours meter).
//   HSChecklistItemOptions: ItemID | OptionValue | OptionOrder   (Dropdown items only)
//   HSChecklistLog: LogID | TemplateID | PerformedBy | Timestamp | Shift | Status | Notes
//     Status: 'Submitted' | 'Flagged'
//   HSChecklistItemResults: ResultID | LogID | ItemID | Result | Remarks
//
// QR SCANNING: reuses the same MVOA.parseAssetQR() format/scanner as
// Daily Ops asset scanning. Which category a scan belongs to is looked
// up from HSCategories' QRMatchKeyword — adding a new category is a
// pure data change (a new HSCategories row + templates/items), no code
// change needed.
//
// AUTO-FLAGGING: a Fail (PassFail, or Numeric crossing its threshold)
// automatically creates a Daily Ops task assigned to Facility Manager,
// in whichever Daily Ops category that HSCategories row specifies.
// ═══════════════════════════════════════════════════════════════

MVOA.registerModule('hs', {
  label: 'Villa Complex Rounds',
  icon: '🛟',
  roles: ['ALL'], // TESTING: opened to all roles temporarily — revert once roles are finalized
  init: function (container) {
    HSModule.mount(container);
  }
});

const HSModule = (function () {
  const FREQUENCY_ORDER = ['Daily', 'Weekly', 'Monthly', 'BiMonthly', 'SixMonthly'];
  const FREQUENCY_LABEL = { Daily: 'Daily', Weekly: 'Weekly', Monthly: 'Monthly', BiMonthly: 'Bi-Monthly', SixMonthly: '6-Monthly' };

  const CATEGORY_COLS = ['CategoryKey', 'Label', 'QRMatchKeyword', 'FailTaskCategory', 'Icon', 'Active', 'RequiresScan', 'Group', 'LayoutImage'];
  const TEMPLATE_COLS = ['TemplateID', 'Name', 'QRTarget', 'Frequency', 'Active', 'ShiftBased', 'RequireOverallNotes', 'WindowStartDay', 'WindowEndDay', 'ShowZoneOfDay', 'FailTaskCategory', 'RoundBased', 'CustomScreen', 'FloorWise'];
  // FloorWise (added 31-Aug-2026): TRUE only for templates whose items are
  // organized as "Floor - Item" (e.g. "Ground Floor - House Keeping"),
  // where each floor should be fillable and submittable on its own instead
  // of requiring every floor's items to be answered before any submit is
  // possible (e.g. Club House Monthly). Deliberately an explicit opt-in
  // flag rather than auto-detected from CheckItem text, so this never
  // silently changes behavior for any other Weekly/Monthly/BiMonthly
  // template that happens to use a "-" in its item names for an unrelated
  // reason. See detectFloorGroups() below for how floors are derived once
  // this flag is set.
  const ITEM_COLS = ['ItemID', 'TemplateID', 'SeqNo', 'CheckItem', 'Requirement', 'InputType', 'ShiftApplicability', 'Active', 'Unit', 'FailThreshold', 'FailDirection', 'Required', 'AssetPrefix', 'TypicalValue', 'DayApplicability'];
  const OPTION_COLS = ['ItemID', 'OptionValue', 'OptionOrder'];
  const LOG_COLS = ['LogID', 'TemplateID', 'PerformedBy', 'Timestamp', 'Shift', 'Status', 'Notes', 'AssetID', 'AssetName'];
  const RESULT_COLS = ['ResultID', 'LogID', 'ItemID', 'Result', 'Remarks'];
  const CATEGORY_ASSET_COLS = ['CategoryKey', 'AssetID', 'AssetLabel', 'Active'];
  const ROUND_WINDOW_COLS = ['RoundKey', 'Label', 'StartHour', 'StartMinute', 'EndHour', 'EndMinute', 'Active'];
  // ADDED Sept 2026 — Water Tanker Request. KLChoice is the dropdown
  // selection itself ('36'|'52'|'Other'); KL is the actual litres-in-KL
  // value used everywhere else (36, 52, or whatever was typed for
  // Other) — kept as two separate columns so "Other" requests still show
  // what was picked, not just the number. EmailStatus/EmailSentDate/
  // EmailError record the outcome of the approval-triggered email
  // (see sendWaterTankerApprovalEmail) separately from the approval
  // decision itself — a request is still correctly "Approved" even if
  // the notification email later fails to send.
  const WATER_TANKER_COLS = [
    'RequestID', 'RequestedBy', 'RequestedDate', 'KLChoice', 'KL',
    'Status', 'DecisionBy', 'DecisionDate', 'DecisionComment',
    'EmailStatus', 'EmailSentDate', 'EmailError'
  ];
  const TAB_WATER_TANKER = 'HSWaterTankerRequests';
  // Single on/off switch for the whole approval-email side of this
  // feature — requesting/approving/the month-wise view all work exactly
  // the same either way; this only controls whether an email actually
  // gets sent on approval, and whether the Supplier and Email-status UI
  // shows up at all. Set to false Sept 2026 per user request while the
  // Apps Script's Gmail authorization is unresolved (the "Sorry, unable
  // to open the file at present" loop on the consent screen — see
  // conversation). Flip back to true once that's sorted and the
  // authorizeGmailAccess test run succeeds.
  const WATER_TANKER_EMAIL_ENABLED = false;
  // No `from` override — the email is sent as whichever Google account the
  // Apps Script proxy is deployed under (mvoa.villas@gmail.com), rather
  // than trying to spoof fm@myansvillas.com as the envelope sender. That
  // address is included as a CC instead, alongside the Secretary, so the
  // FM still sees every outgoing request.
  const WATER_TANKER_CC = 'fm@myansvillas.com,secretary@myansvillas.com';
  // Supplier "To" address is now an editable setting (see
  // TAB_WATER_TANKER_SETTINGS/waterTankerSupplierEmail below), not a fixed
  // constant — this is only the fallback used until a Secretary/Treasurer/
  // President ever changes it, or if that settings tab doesn't exist yet.
  const DEFAULT_WATER_TANKER_SUPPLIER_EMAIL = 'kongutransports15@gmail.com';
  const WATER_TANKER_SETTINGS_COLS = ['Key', 'Value'];
  const TAB_WATER_TANKER_SETTINGS = 'HSWaterTankerSettings';

  let categoriesCache = [];
  let templatesCache = [];
  let itemsCache = [];
  let allItemsCache = []; // unfiltered — includes Active=FALSE items, so a
  // historical log referencing a since-deactivated item (e.g. "Fuse
  // Melting"/"Fuse Burning", removed from the checklist but still present
  // in old submissions) can still show its real name instead of a raw
  // ItemID code. itemsCache stays Active-only everywhere logging/rendering
  // the current checklist happens — this is only for looking up names in
  // old results.
  let itemOptionsCache = [];
  let logsCache = [];
  let categoryAssetsCache = []; // per-asset master list — CategoryKey|AssetID|AssetLabel|Active
  let roundWindowsCache = []; // sheet-driven Security round windows — see loadAll's fail-open fallback
                                 // (e.g. all 18 Distribution Panels), so Due Status can show a
                                 // unit that's never been scanned yet, not just ones with a log
  let waterTankerCache = []; // loaded lazily by renderWaterTankerTab itself (not part of loadAll's
                              // Promise.all) — this is a standalone request/approval screen, not
                              // checklist data, so it only needs to load when actually opened
  let waterTankerSettingsCache = {}; // Key -> Value (e.g. SupplierEmail) — see loadWaterTankerSettings
  let waterTankerSettingsRowsCache = []; // raw rows (with rowNumber) so saveWaterTankerSetting can
                                          // update an existing key's row instead of only appending

  let currentScan = null;    // { assetId, assetName, category, qrTarget }
  let currentTemplate = null;
  let currentShift = '';     // '1st' | '2nd' | '3rd' — Daily only
  let currentFloor = '';     // e.g. 'Ground Floor' — FloorWise templates only, see detectFloorGroups()
  let pendingResults = {};   // ItemID -> { result, remarks }
  let pendingPerformedBy = ''; // editable "who's filling this in" — defaults to logged-in user, but
                                // editable since a technician sometimes enters on behalf of the AMC vendor
  let historyFilter = 'all'; // 'all' | a CategoryKey

  function categoryByKey(key) { return categoriesCache.find(c => c.CategoryKey === key); }
  function categoryLabel(key) { const c = categoryByKey(key); return c ? c.Label : key; }
  function failTaskCategoryFor(key) { const c = categoryByKey(key); return c ? c.FailTaskCategory : ''; }
  // Housekeeping needs its two templates to route Fails to two
  // DIFFERENT Daily Ops categories (Zone Rotation → Landscape & Garden;
  // Building Cleaning → Housekeeping) even though both live under the
  // same Plant Rounds "Housekeeping" category — a per-template override
  // on top of the existing per-category default, blank falls back to
  // the category's own FailTaskCategory exactly as before for every
  // template that doesn't set one.
  function effectiveFailTaskCategory(template, qrTarget) {
    return (template && template.FailTaskCategory) || failTaskCategoryFor(qrTarget);
  }
  // Day-of-week gating for items whose real-world schedule is locked to
  // specific weekdays (e.g. "Sweeping Mon/Wed/Fri") — a comma list of
  // 3-letter day names in DayApplicability; blank means every day, same
  // as always. On a non-matching day the item is treated the same way
  // Required=FALSE items already are (shown, optional, never counted as
  // a Fail if left blank) — this is a SOFT gate layered on top of
  // Required, not a replacement for it: a day-gated item can still have
  // Required=TRUE (it genuinely must be done — just only on its days).
  const WEEKDAY_ABBR = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];
  function isItemDueToday(item, now) {
    if (!item.DayApplicability || !item.DayApplicability.trim()) return true;
    // 'WeeklyOnce' — no fixed day, just needs to happen once during the
    // week (e.g. Cob Web Removal). Always "due" so it never shows the
    // day-locked items' "not scheduled today" treatment; its own weekly
    // check (evaluateWeeklyItemCompliance) handles Fail/task-creation on
    // Sunday instead, same shape as the In/Out Log's weekly evaluation.
    if (item.DayApplicability === 'WeeklyOnce') return true;
    const today = WEEKDAY_ABBR[(now || new Date()).getDay()];
    return item.DayApplicability.split(',').map(s => s.trim()).includes(today);
  }
  // Which landscape zone is due on a given day, for the Zone Rotation
  // template's banner (ShowZoneOfDay=TRUE) — Mon=Zone1..Fri=Zone5,
  // Sat/Sun=catch-up for whatever zone didn't get finished that week.
  // Purely a display label; the checklist items themselves are the
  // same 7 activities regardless of which zone they're being applied
  // to that day. Exported as a day-indexed table (0=Sun..6=Sat, same
  // as Date.getDay()) rather than just a "for today" function, so the
  // Housekeeping Schedule report below can show every weekday's zone
  // at once, not just today's.
  const LANDSCAPE_ZONE_BY_DOW = { 1: 'Zone 1', 2: 'Zone 2', 3: 'Zone 3', 4: 'Zone 4', 5: 'Zone 5' };
  function landscapeZoneForToday(now) {
    const day = (now || new Date()).getDay(); // 0=Sun..6=Sat
    return LANDSCAPE_ZONE_BY_DOW[day] || 'Catch-up / Pending Work';
  }

  function rowsToObjs(rows, cols) {
    return rows.slice(1).map((r, i) => {
      const o = { rowNumber: i + 2 };
      // .trim() every string cell — sheet rows pasted in from elsewhere
      // (Word, Docs, another sheet) can carry invisible characters
      // (trailing spaces, non-breaking spaces) that make an ID LOOK
      // identical on screen but fail a strict === match against the
      // same ID typed cleanly elsewhere — e.g. an ItemID column that
      // silently never matches its own item's results. Doesn't touch
      // non-string values (numbers stay numbers).
      cols.forEach((c, ci) => {
        const v = r[ci];
        o[c] = typeof v === 'string' ? v.trim() : (v !== undefined ? v : '');
      });
      return o;
    }).filter(o => o[cols[0]]);
  }

  async function mount(container) {
    container.innerHTML = `<p class="muted">Loading…</p>`;
    try {
      await loadAll();
    } catch (e) {
      container.innerHTML = `<p class="error-text">Could not load Plant Rounds: ${e.message}</p>`;
      return;
    }
    currentScan = null;
    pruneOldDrafts(); // best-effort cleanup of yesterday-and-older in-progress-round drafts (see the IN-PROGRESS ROUND DRAFT block below)
    renderHome(container);
  }

  async function loadAll(force) {
    const [categories, templates, items, options, logs] = await Promise.all([
      MVOA.sheetsRead(MVOA.TABS.hsCategories),
      MVOA.sheetsRead(MVOA.TABS.hsTemplates),
      MVOA.sheetsRead(MVOA.TABS.hsItems),
      MVOA.sheetsRead(MVOA.TABS.hsItemOptions),
      MVOA.sheetsRead(MVOA.TABS.hsLog),
      MVOA.loadPlantRoundsPermissionsMatrix(force)
    ]);
    categoriesCache = rowsToObjs(categories, CATEGORY_COLS).filter(c => c.Active === 'TRUE' || c.Active === 'true' || c.Active === true || c.Active === '1');
    templatesCache = rowsToObjs(templates, TEMPLATE_COLS).filter(t => t.Active === 'TRUE' || t.Active === 'true' || t.Active === true || t.Active === '1');
    allItemsCache = rowsToObjs(items, ITEM_COLS);
    itemsCache = allItemsCache.filter(i => i.Active === 'TRUE' || i.Active === 'true' || i.Active === true || i.Active === '1');
    itemOptionsCache = rowsToObjs(options, OPTION_COLS);
    logsCache = rowsToObjs(logs, LOG_COLS);
    // Optional tab — a per-asset master list (e.g. all 18 Distribution
    // Panels) so Due Status can show a unit that's never been scanned
    // yet. Read separately and fail open: until this tab exists, or for
    // an installation that never needs it, Plant Rounds works exactly
    // as before — this only adds pre-registered rows, never required.
    try {
      const categoryAssets = await MVOA.sheetsRead(MVOA.TABS.hsCategoryAssets);
      categoryAssetsCache = rowsToObjs(categoryAssets, CATEGORY_ASSET_COLS).filter(a => a.Active === 'TRUE' || a.Active === 'true' || a.Active === true || a.Active === '1');
    } catch (e) {
      categoryAssetsCache = [];
    }
    // Optional tab — Security's Daily Rounds windows (RoundKey, Label,
    // StartHour, StartMinute, EndHour, EndMinute, Active), sheet-driven
    // so a round can be added, relabeled, retimed, or disabled without
    // a code deploy. Fails open to today's exact Round1/Round2 setup if
    // the tab doesn't exist yet, so nothing changes until it's created.
    try {
      const roundWindows = await MVOA.sheetsRead(MVOA.TABS.hsRoundWindows);
      roundWindowsCache = rowsToObjs(roundWindows, ROUND_WINDOW_COLS).filter(r => r.Active === 'TRUE' || r.Active === 'true' || r.Active === true || r.Active === '1');
    } catch (e) {
      roundWindowsCache = [
        { RoundKey: 'Round1', Label: 'Round 1', StartHour: '2', StartMinute: '0', EndHour: '3', EndMinute: '0' },
        { RoundKey: 'Round2', Label: 'Round 2', StartHour: '16', StartMinute: '0', EndHour: '17', EndMinute: '0' }
      ];
    }
  }

  // ───────────────────────────────────────────────────────────
  // HOME — scan entry point + recent activity
  // ───────────────────────────────────────────────────────────
  function renderHome(container) {
    const user = MVOA.getUser();
    // Passive, non-blocking, system-wide overdue check — every time
    // anyone opens this home screen, not just whenever a specific
    // category happens to get scanned. Covers every Plant Rounds
    // category (see the functions' own comments for the two mechanisms
    // this actually runs). Never awaited — never blocks this render.
    evaluateAllMissedRounds();
    evaluateAllOverdueChecklists();
    const recent = logsCache.slice().sort((a, b) => (b.Timestamp || '').localeCompare(a.Timestamp || '')).slice(0, 5);
    const visibleCategories = categoriesCache.filter(c => MVOA.canViewPlantRoundsSection(c.CategoryKey, user));
    // All categories — regardless of Daily/Weekly/Monthly frequency or
    // any optional Group label — are shown together in a single window
    // here, in the same order as the HSCategories sheet. (Previously,
    // categories with a Group value like "Monthly Inspections" were
    // split into their own separate labeled box below the main row;
    // that visual split was removed per user request so the technician
    // sees one flat list of all equipment/areas to choose from.)
    container.innerHTML = `
      <div class="card" style="max-width:520px;margin:0 0 16px 0;">
        <p class="muted" style="margin:0 0 10px;">Choose which equipment/area you're logging.</p>
        <div id="hs-category-tabs" style="display:flex;flex-wrap:wrap;gap:8px;"></div>
      </div>
      <div style="margin-bottom:16px;display:flex;flex-wrap:wrap;gap:8px;">
        <button id="hs-due-dashboard-btn" class="btn-secondary">📊 Due Status</button>
        <button id="hs-history-btn" class="btn-secondary">📅 Full History</button>
        <button id="hs-reports-btn" class="btn-secondary">📈 More Reports</button>
        <button id="hs-eos-btn" class="btn-secondary">📝 End of Shift Report</button>
        <button id="hs-diesel-btn" class="btn-secondary">⛽ Log Diesel Top-Up</button>
        <button id="hs-shiftduty-btn" class="btn-secondary">🗓️ Shift Duty</button>
        <button id="hs-amc-btn" class="btn-secondary">📋 AMC &amp; Compliance</button>
        <button id="hs-watertanker-btn" class="btn-secondary">💧 Water Tanker Request</button>
      </div>
      <p class="muted" style="margin:0 0 8px;">Recent activity</p>
      <div id="hs-recent"></div>
    `;
    const tabsEl = container.querySelector('#hs-category-tabs');
    tabsEl.innerHTML = visibleCategories.length
      ? visibleCategories.map(c => `<button class="btn-secondary hs-category-tab" data-category="${c.CategoryKey}" style="flex:1;min-width:120px;">${c.Icon || ''} ${escapeHtml(c.Label)}</button>`).join('')
      : '<p class="muted">You don\'t have access to any Plant Rounds categories yet.</p>';
    tabsEl.querySelectorAll('.hs-category-tab').forEach(btn => {
      btn.addEventListener('click', () => handleCategoryTabClick(btn.dataset.category, container));
    });

    const recentEl = container.querySelector('#hs-recent');
    recentEl.innerHTML = recent.length ? recent.map(l => logCardHtml(l)).join('') : '<p class="muted">No checklist rounds logged yet.</p>';
    wireLogCardDrilldowns(recentEl);
    container.querySelector('#hs-history-btn').addEventListener('click', () => renderHistory(container));
    container.querySelector('#hs-due-dashboard-btn').addEventListener('click', () => renderDueDashboard(container));
    container.querySelector('#hs-reports-btn').addEventListener('click', () => renderReportsMenu(container));
    container.querySelector('#hs-eos-btn').addEventListener('click', () => renderEndOfShiftPicker(container));
    container.querySelector('#hs-diesel-btn').addEventListener('click', () => renderDieselTopUpEntry(container));
    container.querySelector('#hs-shiftduty-btn').addEventListener('click', () => renderShiftDuty(container));
    container.querySelector('#hs-amc-btn').addEventListener('click', () => renderAmcCompliance(container));
    container.querySelector('#hs-watertanker-btn').addEventListener('click', () => renderWaterTankerTab(container));
  }

  // ───────────────────────────────────────────────────────────
  // DIESEL TOP-UP QUICK ENTRY — a top-up can happen at ANY point
  // during a shift (whenever it's actually delivered/added), not just
  // at shift start like the rest of that shift's readings. So this is
  // deliberately NOT part of the QR-scan-and-submit flow, and
  // deliberately doesn't lock out the rest of that shift's checklist
  // — same reasoning and same "pick from today's already-submitted
  // shifts" shape as the End of Shift Report above, just updating one
  // specific item on that shift's log instead of its Notes field.
  //
  // "Fuel Level" (the routine per-shift tank-level reading) is shown
  // here read-only for context only — it's entered on the shift-start
  // checklist, not here (see the force-exclude in renderChecklistForm's
  // items filter and the header comment on loadDgOperationsData for
  // the full math). The ONLY thing actually editable on this screen is
  // the litres topped up, and it's optional — left blank on any shift
  // with no top-up.
  //
  // Once a value is saved for a shift it LOCKS (shown read-only, no
  // more Save button) for the rest of that shift — editing again only
  // opens back up once the NEXT shift's checklist has been submitted
  // and its own window is active, same as every other reading here.
  // ───────────────────────────────────────────────────────────
  function renderDieselTopUpEntry(container) {
    // "Diesel Level Before Top Up" is kept as a fallback display source
    // only, for a site whose sheet somehow has no Fuel Level item —
    // Fuel Level is what's actually filled in every shift now (see
    // loadDgOperationsData's header comment), so it's preferred here.
    const legacyLevelItem = itemsCache.find(i => /^fuel level$/i.test((i.CheckItem || '').trim()));
    const beforeItem = itemsCache.find(i => /diesel level before top up/i.test(i.CheckItem));
    const levelItem = legacyLevelItem || beforeItem;
    const afterItem = itemsCache.find(i => /diesel level after top up/i.test(i.CheckItem));
    if (!levelItem || !afterItem) {
      container.innerHTML = `
        <div class="mvoa-row" style="margin-bottom:10px;">
          <button id="hs-back-home" class="btn-secondary">← Back to Villa Complex Rounds</button>
          <strong>⛽ Log Diesel Top-Up</strong>
        </div>
        <p class="muted">Fuel Level / Diesel Topped Up items aren't configured yet.</p>
      `;
      container.querySelector('#hs-back-home').addEventListener('click', () => renderHome(container));
      return;
    }
    const template = templatesCache.find(t => t.TemplateID === afterItem.TemplateID);
    const user = MVOA.getUser();
    container.innerHTML = `
      <div class="mvoa-row" style="margin-bottom:10px;">
        <button id="hs-back-home" class="btn-secondary">← Back to Villa Complex Rounds</button>
        <strong>⛽ Log Diesel Top-Up</strong>
      </div>
      <p class="muted" style="margin:0 0 12px;">No QR scan needed. Log this any time during a shift that's already been logged today. Optional — only fill in if a top-up actually happens. Locks once saved, for the rest of that shift.</p>
      <div id="hs-diesel-list"></div>
    `;
    container.querySelector('#hs-back-home').addEventListener('click', () => renderHome(container));

    const listEl = container.querySelector('#hs-diesel-list');
    if (!template || !MVOA.canEditPlantRoundsSection(template.QRTarget, user)) {
      listEl.innerHTML = '<p class="muted">You don\'t have edit access here.</p>';
      return;
    }
    const shiftRows = ['1st', '2nd', '3rd'].map(shift => {
      const log = todaysLogFor(template.TemplateID, shift);
      // Only the shift whose clock window is happening RIGHT NOW —
      // a top-up can happen any time during an active shift, but a
      // shift that's already ended shouldn't still be editable just
      // because it was logged earlier today.
      if (!log || !isWithinShiftWindow(shift, new Date())) return null;
      return { shift, log };
    }).filter(Boolean);
    if (!shiftRows.length) {
      listEl.innerHTML = '<p class="muted">No shift is both currently active and already logged today — a top-up can only be logged during the shift\'s own clock window, once that shift\'s checklist has been submitted.</p>';
      return;
    }

    async function loadExisting() {
      const results = await loadItemResults();
      return shiftRows.map(r => ({
        ...r,
        beforeResult: results.find(rr => rr.LogID === r.log.LogID && rr.ItemID === levelItem.ItemID) || null,
        afterResult: results.find(rr => rr.LogID === r.log.LogID && rr.ItemID === afterItem.ItemID) || null
      }));
    }

    listEl.innerHTML = '<p class="muted">Loading…</p>';
    loadExisting().then(rows => {
      listEl.innerHTML = rows.map((r, i) => {
        // Locked once a value has already been saved for this shift —
        // no re-editing until the next shift's window opens up its own
        // fresh (empty) entry.
        const locked = !!(r.afterResult && r.afterResult.Result !== '');
        return `
        <div class="mvoa-list-item">
          <strong>${shiftLabel(r.shift)} Shift</strong>
          <p class="muted" style="margin:4px 0;font-size:0.8rem;">Shift logged by ${escapeHtml(r.log.PerformedBy)} · ${formatDate(r.log.Timestamp)}</p>
          <p class="muted" style="margin:4px 0;font-size:0.85rem;">Diesel level at shift start: <strong>${r.beforeResult ? escapeHtml(r.beforeResult.Result) + '%' : '—'}</strong></p>
          ${locked ? `
            <p style="margin:4px 0;font-weight:700;">✅ Diesel Topped Up: ${escapeHtml(r.afterResult.Result)} litres</p>
            <p class="muted" style="margin:0;font-size:0.75rem;">Locked for this shift — opens up again once the next shift's checklist is submitted.</p>
          ` : `
            <label>Diesel Topped Up (Litres) — optional, only if a top-up happens
              <input type="number" class="hs-diesel-after" data-idx="${i}" min="0" step="any" placeholder="Leave blank if no top-up this shift">
            </label>
            <button class="btn-primary hs-diesel-save" data-idx="${i}" style="width:100%;margin-top:6px;">Save</button>
            <p class="error-text hs-diesel-error" data-idx="${i}" style="min-height:1em;margin-top:4px;"></p>
          `}
        </div>
      `;
      }).join('');

      listEl.querySelectorAll('.hs-diesel-save').forEach(btn => {
        btn.addEventListener('click', async () => {
          const idx = btn.dataset.idx;
          const row = rows[idx];
          const errEl = listEl.querySelector(`.hs-diesel-error[data-idx="${idx}"]`);
          const afterVal = listEl.querySelector(`.hs-diesel-after[data-idx="${idx}"]`).value.trim();
          errEl.textContent = '';
          if (afterVal === '') { errEl.textContent = 'Enter the litres topped up, or leave this screen if no top-up happened.'; return; }
          if (Number(afterVal) <= 0) { errEl.textContent = 'Enter a litres value greater than 0.'; return; }
          btn.disabled = true;
          btn.textContent = 'Saving…';
          try {
            const existingRows = await MVOA.sheetsRead(MVOA.TABS.hsItemResults);
            const existingIds = existingRows.slice(1).map(r => r[0]).filter(Boolean);
            let nextNum = 1;
            existingIds.forEach(id => {
              const m = String(id).match(/^HSRES-(\d+)$/);
              if (m) nextNum = Math.max(nextNum, parseInt(m[1], 10) + 1);
            });
            if (row.afterResult) {
              await MVOA.sheetsUpdateRow(MVOA.TABS.hsItemResults, row.afterResult.rowNumber, RESULT_COLS.map(c => ({ ResultID: row.afterResult.ResultID, LogID: row.log.LogID, ItemID: afterItem.ItemID, Result: afterVal, Remarks: '' })[c]));
            } else {
              const resultId = 'HSRES-' + String(nextNum).padStart(5, '0');
              await MVOA.sheetsAppend(MVOA.TABS.hsItemResults, RESULT_COLS.map(c => ({ ResultID: resultId, LogID: row.log.LogID, ItemID: afterItem.ItemID, Result: afterVal, Remarks: '' })[c]));
            }
            // Re-render the whole screen from fresh data (sheetsRead
            // always reads live — no stale-cache risk) so the just-saved
            // shift flips to its locked, read-only state immediately.
            renderDieselTopUpEntry(container);
          } catch (e) {
            errEl.textContent = 'Could not save: ' + e.message;
            btn.disabled = false;
            btn.textContent = 'Save';
          }
        });
      });
    });
  }

  // ───────────────────────────────────────────────────────────
  // WATER TANKER REQUEST — added Sept 2026. Request is Facility
  // Manager-only; approval is any ONE of Secretary/Treasurer/President
  // (first to act decides, same "any one qualifying role" shape as
  // Attendance's Leave Application approval). On approval, an email is
  // sent (via the same Apps Script proxy used for photo uploads — see
  // MVOA.sendEmailViaProxy in shared.js) to the tanker supplier (an
  // editable setting — see waterTankerSupplierEmail/
  // renderWaterTankerSupplierSection — not a fixed address, since the
  // supplier can change), cc'ing both the Facility Manager and the
  // Secretary, regardless of which of the three approver roles actually
  // clicked Approve. The email is sent as whichever Google account the
  // Apps Script proxy runs under (no envelope-From spoofing) — the
  // "Facility Manager, MVOA" wording only appears in the signature line
  // of the body text, per the exact wording specified. A failed email
  // send does NOT undo the approval — the request stays Approved either
  // way; the email outcome is recorded separately (EmailStatus) so a
  // failure is
  // visible and can be retried/resent manually if needed.
  // ───────────────────────────────────────────────────────────
  function objToRow(cols, o) { return cols.map(c => (o[c] !== undefined && o[c] !== null) ? o[c] : ''); }

  // Same tolerant role/title matching style as module-finance.js's
  // roleMatchesToken and module-attendance.js's canManageCategoriesAndHolidays
  // — Role code match first (Roles sheet code, e.g. 'FM'), falling back to
  // a free-text Title match for anyone whose Role column isn't set to the
  // exact code. Admin/DEV can always act, same convention used everywhere
  // else in this app.
  function isFMPerson(user) {
    if (!user) return false;
    if (MVOA.isAdmin(user)) return true;
    const role = String(user.role || '').toUpperCase();
    const title = String(user.title || '').toLowerCase();
    return role === 'FM' || title.indexOf('facility manager') !== -1;
  }
  function canApproveWaterTanker(user) {
    if (!user) return false;
    if (MVOA.isAdmin(user)) return true;
    const role = String(user.role || '').toUpperCase();
    const title = String(user.title || '').toLowerCase();
    return role === 'SECY' || role === 'TRES' || role === 'PRES' ||
      title.indexOf('secretary') !== -1 || title.indexOf('treasurer') !== -1 || title.indexOf('president') !== -1;
  }

  async function loadWaterTankerCache() {
    const rows = await MVOA.sheetsRead(TAB_WATER_TANKER).catch(() => []);
    return rowsToObjs(rows, WATER_TANKER_COLS);
  }

  // Key -> Value settings store for this feature (currently just
  // SupplierEmail) — same shape as AttSettings in module-attendance.js.
  // Fails open to an empty cache (falling back to
  // DEFAULT_WATER_TANKER_SUPPLIER_EMAIL) until the tab exists, i.e. until
  // someone actually changes the supplier for the first time.
  async function loadWaterTankerSettings() {
    const rows = await MVOA.sheetsRead(TAB_WATER_TANKER_SETTINGS).catch(() => []);
    waterTankerSettingsRowsCache = rowsToObjs(rows, WATER_TANKER_SETTINGS_COLS);
    waterTankerSettingsCache = {};
    waterTankerSettingsRowsCache.forEach(o => { waterTankerSettingsCache[o.Key] = o.Value; });
  }
  function waterTankerSupplierEmail() {
    return waterTankerSettingsCache.SupplierEmail || DEFAULT_WATER_TANKER_SUPPLIER_EMAIL;
  }
  // Upsert-by-key — updates the existing row if this Key was already
  // saved once before, otherwise appends a new one (auto-creating the
  // tab on the very first save, same pattern as every other
  // sheetsEnsureTab call in this module).
  async function saveWaterTankerSetting(key, value) {
    await MVOA.sheetsEnsureTab(TAB_WATER_TANKER_SETTINGS, WATER_TANKER_SETTINGS_COLS);
    const existing = waterTankerSettingsRowsCache.find(r => r.Key === key);
    if (existing) {
      await MVOA.sheetsUpdateRow(TAB_WATER_TANKER_SETTINGS, existing.rowNumber, objToRow(WATER_TANKER_SETTINGS_COLS, { Key: key, Value: value }));
    } else {
      await MVOA.sheetsAppend(TAB_WATER_TANKER_SETTINGS, objToRow(WATER_TANKER_SETTINGS_COLS, { Key: key, Value: value }));
    }
  }

  function renderWaterTankerTab(container) {
    const user = MVOA.getUser();
    const canRequest = isFMPerson(user);
    const canApprove = canApproveWaterTanker(user);
    container.innerHTML = `
      <div class="mvoa-row" style="margin-bottom:10px;">
        <button id="hs-back-home" class="btn-secondary">← Back to Villa Complex Rounds</button>
        <strong>💧 Water Tanker Request</strong>
      </div>
      <div id="hs-wt-body"><p class="muted">Loading…</p></div>
    `;
    container.querySelector('#hs-back-home').addEventListener('click', () => renderHome(container));
    const bodyEl = container.querySelector('#hs-wt-body');
    if (!canRequest && !canApprove) {
      bodyEl.innerHTML = '<p class="muted">You don\'t have access to Water Tanker Requests. Requests are raised by the Facility Manager; approval is by Secretary, Treasurer or President.</p>';
      return;
    }
    Promise.all([loadWaterTankerCache(), loadWaterTankerSettings()]).then(([rows]) => {
      waterTankerCache = rows;
      renderWaterTankerBody(bodyEl, container, user, canRequest, canApprove);
    }).catch(e => {
      bodyEl.innerHTML = `<p class="error-text">Could not load Water Tanker Requests: ${escapeHtml(e.message)}</p>`;
    });
  }

  function waterTankerKLLabel(r) {
    return `${escapeHtml(r.KL)} KL${r.KLChoice === 'Other' ? ' (custom)' : ''}`;
  }

  function renderWaterTankerBody(bodyEl, container, user, canRequest, canApprove) {
    const pending = waterTankerCache.filter(r => r.Status === 'Pending').sort((a, b) => (a.RequestedDate || '').localeCompare(b.RequestedDate || ''));
    const mine = waterTankerCache.filter(r => r.RequestedBy === user.name).sort((a, b) => (b.RequestedDate || '').localeCompare(a.RequestedDate || ''));
    bodyEl.innerHTML = `
      ${WATER_TANKER_EMAIL_ENABLED ? `
        <div class="card" style="margin-bottom:12px;">
          <strong>Tanker Supplier</strong>
          <div id="hs-wt-supplier" style="margin-top:8px;"></div>
        </div>
      ` : ''}
      ${canRequest ? `
        <div class="card" style="margin-bottom:12px;">
          <strong>Request a Tanker</strong>
          <div id="hs-wt-request-form" style="margin-top:10px;"></div>
        </div>
        <div class="card" style="margin-bottom:12px;">
          <strong>Your Requests</strong>
          <div id="hs-wt-mine" style="margin-top:8px;">
            ${mine.length ? mine.map(r => `
              <div class="mvoa-list-item">
                <strong>${waterTankerKLLabel(r)}</strong> ${MVOA.statusBadgeHtml(r.Status)}
                <p class="muted" style="margin:4px 0;font-size:0.8rem;">Requested ${formatDate(r.RequestedDate)}</p>
                ${r.DecisionBy ? `<p class="muted" style="margin:0;font-size:0.8rem;">${escapeHtml(r.Status)} by ${escapeHtml(r.DecisionBy)} · ${formatDate(r.DecisionDate)}${r.DecisionComment ? ' — "' + escapeHtml(r.DecisionComment) + '"' : ''}</p>` : ''}
                ${WATER_TANKER_EMAIL_ENABLED && r.Status === 'Approved' ? (r.EmailStatus === 'Sent' ? `<p style="margin:2px 0 0;font-size:0.8rem;color:#1e6b33;">✅ Supplier email sent ${formatDate(r.EmailSentDate)}</p>` : r.EmailStatus === 'Failed' ? `<p style="margin:2px 0 0;font-size:0.8rem;color:#842029;">⚠️ Supplier email failed to send — let your Secretary/Treasurer/President know.</p>` : '') : ''}
              </div>
            `).join('') : '<p class="muted">No requests filed yet.</p>'}
          </div>
        </div>
      ` : ''}
      ${canApprove ? `
        <div class="card" style="margin-bottom:12px;">
          <strong>Pending Approvals${pending.length ? ` (${pending.length})` : ''}</strong>
          <div id="hs-wt-pending" style="margin-top:8px;">
            ${pending.length ? pending.map(r => `
              <div class="mvoa-list-item" data-id="${r.RequestID}">
                <strong>${waterTankerKLLabel(r)}</strong>
                <p class="muted" style="margin:4px 0;font-size:0.8rem;">Requested by ${escapeHtml(r.RequestedBy)} · ${formatDate(r.RequestedDate)}</p>
                <div class="mvoa-row" style="gap:6px;">
                  <button class="btn-primary hs-wt-approve" data-id="${r.RequestID}" style="flex:1;">✅ Approve</button>
                  <button class="btn-secondary hs-wt-reject" data-id="${r.RequestID}" style="flex:1;">✖️ Reject</button>
                </div>
                <p class="error-text hs-wt-decide-error" data-id="${r.RequestID}" style="min-height:1em;margin-top:4px;"></p>
              </div>
            `).join('') : '<p class="muted">Nothing pending.</p>'}
          </div>
        </div>
      ` : ''}
      <div class="card">
        <strong>Month-wise View</strong>
        <div id="hs-wt-months" style="margin-top:8px;"></div>
      </div>
    `;
    if (WATER_TANKER_EMAIL_ENABLED) renderWaterTankerSupplierSection(bodyEl.querySelector('#hs-wt-supplier'), container, canApprove);
    if (canRequest) renderWaterTankerRequestForm(bodyEl.querySelector('#hs-wt-request-form'), container, user);
    if (canApprove) {
      bodyEl.querySelectorAll('.hs-wt-approve').forEach(btn => btn.addEventListener('click', () => decideWaterTanker(bodyEl, container, user, btn.dataset.id, 'Approved')));
      bodyEl.querySelectorAll('.hs-wt-reject').forEach(btn => btn.addEventListener('click', () => decideWaterTanker(bodyEl, container, user, btn.dataset.id, 'Rejected')));
    }
    renderWaterTankerMonthView(bodyEl.querySelector('#hs-wt-months'));
  }

  // Supplier "To" address, editable in place — view-only for the FM
  // (they need to see who requests go to, but changing the supplier is
  // an approver-level decision); Secretary/Treasurer/President/admin get
  // an Edit control. Saved via saveWaterTankerSetting (upserts the
  // 'SupplierEmail' key), then the whole tab re-renders so every panel
  // (including the email preview implicit in future sends) picks up the
  // new address immediately.
  function renderWaterTankerSupplierSection(hostEl, container, canApprove) {
    const email = waterTankerSupplierEmail();
    hostEl.innerHTML = `
      <p style="margin:0;">Requests are sent to: <strong>${escapeHtml(email)}</strong></p>
      ${canApprove ? `
        <button id="hs-wt-supplier-edit-btn" class="btn-secondary" style="margin-top:8px;">✏️ Change Supplier Email</button>
        <div id="hs-wt-supplier-form" style="margin-top:8px;"></div>
      ` : ''}
    `;
    if (!canApprove) return;
    hostEl.querySelector('#hs-wt-supplier-edit-btn').addEventListener('click', () => {
      const formEl = hostEl.querySelector('#hs-wt-supplier-form');
      formEl.innerHTML = `
        <input type="email" id="hs-wt-supplier-input" value="${escapeHtml(email)}" placeholder="supplier@example.com" style="width:100%;">
        <div class="mvoa-row" style="gap:6px;margin-top:6px;">
          <button id="hs-wt-supplier-save" class="btn-primary" style="flex:1;">Save</button>
          <button id="hs-wt-supplier-cancel" class="btn-secondary" style="flex:1;">Cancel</button>
        </div>
        <p class="error-text" id="hs-wt-supplier-error" style="min-height:1em;margin-top:4px;"></p>
      `;
      formEl.querySelector('#hs-wt-supplier-cancel').addEventListener('click', () => { formEl.innerHTML = ''; });
      formEl.querySelector('#hs-wt-supplier-save').addEventListener('click', async () => {
        const errEl = formEl.querySelector('#hs-wt-supplier-error');
        const val = formEl.querySelector('#hs-wt-supplier-input').value.trim();
        if (!val || val.indexOf('@') === -1) { errEl.textContent = 'Enter a valid email address.'; return; }
        const btn = formEl.querySelector('#hs-wt-supplier-save');
        btn.disabled = true;
        btn.textContent = 'Saving…';
        try {
          await saveWaterTankerSetting('SupplierEmail', val);
          await MVOA.logAudit({ module: 'WaterTanker', requestId: '', eventType: 'SupplierEmailChanged', comment: `${email} → ${val}` });
          renderWaterTankerTab(container);
        } catch (e) {
          errEl.textContent = 'Could not save: ' + e.message;
          btn.disabled = false;
          btn.textContent = 'Save';
        }
      });
    });
  }

  function renderWaterTankerRequestForm(formEl, container, user) {
    formEl.innerHTML = `
      <label>Quantity
        <select id="hs-wt-kl-choice">
          <option value="36">36 KL</option>
          <option value="52">52 KL</option>
          <option value="Other">Other (specify)</option>
        </select>
      </label>
      <input type="number" id="hs-wt-kl-other" min="0" step="any" placeholder="Enter KL" style="display:none;margin-top:6px;">
      <button id="hs-wt-submit-btn" class="btn-primary" style="width:100%;margin-top:10px;">Submit Request</button>
      <p class="error-text" id="hs-wt-form-error" style="min-height:1em;margin-top:4px;"></p>
    `;
    const choiceEl = formEl.querySelector('#hs-wt-kl-choice');
    const otherEl = formEl.querySelector('#hs-wt-kl-other');
    choiceEl.addEventListener('change', () => {
      otherEl.style.display = choiceEl.value === 'Other' ? '' : 'none';
    });
    const errEl = formEl.querySelector('#hs-wt-form-error');
    formEl.querySelector('#hs-wt-submit-btn').addEventListener('click', async () => {
      errEl.textContent = '';
      const choice = choiceEl.value;
      const kl = choice === 'Other' ? parseFloat(otherEl.value) : parseFloat(choice);
      if (!kl || isNaN(kl) || kl <= 0) { errEl.textContent = 'Enter a valid KL quantity.'; return; }
      const btn = formEl.querySelector('#hs-wt-submit-btn');
      btn.disabled = true;
      btn.textContent = 'Submitting…';
      try {
        await MVOA.sheetsEnsureTab(TAB_WATER_TANKER, WATER_TANKER_COLS);
        const existingRows = await MVOA.sheetsRead(TAB_WATER_TANKER).catch(() => []);
        const existingIds = existingRows.slice(1).map(r => r[0]).filter(Boolean);
        const requestId = MVOA.nextId('WTR', existingIds);
        const row = {
          RequestID: requestId,
          RequestedBy: user.name,
          RequestedDate: new Date().toISOString(),
          KLChoice: choice,
          KL: String(kl),
          Status: 'Pending',
          DecisionBy: '', DecisionDate: '', DecisionComment: '',
          EmailStatus: '', EmailSentDate: '', EmailError: ''
        };
        await MVOA.sheetsAppend(TAB_WATER_TANKER, objToRow(WATER_TANKER_COLS, row));
        await MVOA.logAudit({ module: 'WaterTanker', requestId, eventType: 'Requested', comment: `${kl} KL`, statusAfter: 'Pending' });
        renderWaterTankerTab(container);
      } catch (e) {
        errEl.textContent = 'Could not submit: ' + e.message;
        btn.disabled = false;
        btn.textContent = 'Submit Request';
      }
    });
  }

  async function decideWaterTanker(bodyEl, container, user, requestId, decision) {
    const req = waterTankerCache.find(r => r.RequestID === requestId);
    if (!req) return;
    const errEl = bodyEl.querySelector(`.hs-wt-decide-error[data-id="${requestId}"]`);
    const approveBtn = bodyEl.querySelector(`.hs-wt-approve[data-id="${requestId}"]`);
    const rejectBtn = bodyEl.querySelector(`.hs-wt-reject[data-id="${requestId}"]`);
    if (errEl) errEl.textContent = '';
    if (approveBtn) approveBtn.disabled = true;
    if (rejectBtn) rejectBtn.disabled = true;
    try {
      const decisionRow = {
        ...req,
        Status: decision,
        DecisionBy: user.name,
        DecisionDate: new Date().toISOString(),
        DecisionComment: ''
      };
      await MVOA.sheetsUpdateRow(TAB_WATER_TANKER, req.rowNumber, objToRow(WATER_TANKER_COLS, decisionRow));
      await MVOA.logAudit({ module: 'WaterTanker', requestId, eventType: decision, statusAfter: decision });
      if (decision === 'Approved' && WATER_TANKER_EMAIL_ENABLED) {
        await sendWaterTankerApprovalEmail(decisionRow);
      }
      renderWaterTankerTab(container);
    } catch (e) {
      if (errEl) errEl.textContent = 'Could not record decision: ' + e.message;
      if (approveBtn) approveBtn.disabled = false;
      if (rejectBtn) rejectBtn.disabled = false;
    }
  }

  // Fires the supplier notification email and records the outcome on the
  // SAME row (EmailStatus/EmailSentDate/EmailError) — a failure here is
  // caught and recorded, never thrown back up to decideWaterTanker, since
  // the approval itself must stand regardless of whether the email goes
  // through.
  async function sendWaterTankerApprovalEmail(req) {
    const subject = `Water Tanker Request — ${req.KL} KL`;
    const body = `Kindly send water tanker with ${req.KL} KL to Myans Villas, Maya Street, 35/3 ECR, Kanathur, 603112. Please acknowledge receipt of this email and confirm.\n\nwith best regards,\nFacility Manager, MVOA`;
    try {
      await MVOA.sendEmailViaProxy({ to: waterTankerSupplierEmail(), cc: WATER_TANKER_CC, subject, body });
      await MVOA.sheetsUpdateRow(TAB_WATER_TANKER, req.rowNumber, objToRow(WATER_TANKER_COLS, { ...req, EmailStatus: 'Sent', EmailSentDate: new Date().toISOString(), EmailError: '' }));
    } catch (e) {
      await MVOA.sheetsUpdateRow(TAB_WATER_TANKER, req.rowNumber, objToRow(WATER_TANKER_COLS, { ...req, EmailStatus: 'Failed', EmailError: e.message })).catch(() => {});
    }
  }

  function renderWaterTankerMonthView(hostEl) {
    const byMonth = {};
    waterTankerCache.forEach(r => {
      const d = new Date(r.RequestedDate);
      if (isNaN(d)) return;
      const key = d.getFullYear() + '-' + String(d.getMonth() + 1).padStart(2, '0');
      (byMonth[key] = byMonth[key] || []).push(r);
    });
    const months = Object.keys(byMonth).sort().reverse();
    hostEl.innerHTML = months.length ? months.map(m => {
      const rows = byMonth[m].slice().sort((a, b) => (b.RequestedDate || '').localeCompare(a.RequestedDate || ''));
      const label = new Date(m + '-01T00:00:00').toLocaleDateString('en-GB', { month: 'long', year: 'numeric' });
      return `
        <div style="margin-bottom:14px;">
          <p style="margin:0 0 6px;font-weight:700;">${escapeHtml(label)}</p>
          <div style="overflow-x:auto;">
            <table style="width:100%;border-collapse:collapse;font-size:0.82rem;">
              <thead><tr style="text-align:left;border-bottom:1px solid #ddd;">
                <th style="padding:4px 6px;">Requested</th><th style="padding:4px 6px;">By</th>
                <th style="padding:4px 6px;">KL</th><th style="padding:4px 6px;">Status</th>
                <th style="padding:4px 6px;">Decision</th>${WATER_TANKER_EMAIL_ENABLED ? '<th style="padding:4px 6px;">Email</th>' : ''}
              </tr></thead>
              <tbody>
                ${rows.map(r => `
                  <tr style="border-bottom:1px solid #eee;">
                    <td style="padding:4px 6px;">${formatDate(r.RequestedDate)}</td>
                    <td style="padding:4px 6px;">${escapeHtml(r.RequestedBy)}</td>
                    <td style="padding:4px 6px;">${waterTankerKLLabel(r)}</td>
                    <td style="padding:4px 6px;">${MVOA.statusBadgeHtml(r.Status)}</td>
                    <td style="padding:4px 6px;">${r.DecisionBy ? escapeHtml(r.DecisionBy) + ' · ' + formatDate(r.DecisionDate) : '—'}</td>
                    ${WATER_TANKER_EMAIL_ENABLED ? `<td style="padding:4px 6px;">${r.Status === 'Approved' ? (r.EmailStatus === 'Sent' ? '✅ Sent' : r.EmailStatus === 'Failed' ? '⚠️ Failed' : '—') : '—'}</td>` : ''}
                  </tr>
                `).join('')}
              </tbody>
            </table>
          </div>
        </div>
      `;
    }).join('') : '<p class="muted">No requests yet.</p>';
  }

  // Called when a category tab on Home is tapped. RequiresScan=FALSE
  // categories (e.g. a future "Security" with no physical QR-scannable
  // equipment) skip the scanner entirely and go straight to the
  // checklist list. Everything else opens the scanner already knowing
  // which category was expected, so a mismatch (scanning the wrong
  // equipment for the tab you picked) can be caught and flagged.
  function handleCategoryTabClick(categoryKey, container) {
    const cat = categoryByKey(categoryKey);
    if (!cat) return;
    const requiresScan = !(cat.RequiresScan === 'FALSE' || cat.RequiresScan === 'false');
    if (!requiresScan) {
      currentScan = { assetId: '', assetName: '', category: cat.Label, qrTarget: categoryKey };
      renderScanResult(container);
      return;
    }
    openQrScanner(container, categoryKey);
  }

  // ───────────────────────────────────────────────────────────
  // END OF SHIFT REPORT — a separate, later step from the checklist
  // itself. The checklist is filled at the START of a shift; this
  // lets the technician come back at the END of their shift to note
  // any event. Only the shift that's CURRENTLY within its own clock
  // window is offered — same isWithinShiftWindow gate as Diesel
  // Top-Up — so a technician can't reach back and edit a prior
  // shift's end-of-shift note once that shift has ended. Also still
  // requires that shift to actually have a log today; you can't
  // report on a shift that was never submitted.
  // ───────────────────────────────────────────────────────────
  function renderEndOfShiftPicker(container) {
    const user = MVOA.getUser();
    const dailyTemplates = templatesCache.filter(t => t.Frequency === 'Daily' && (t.ShiftBased === 'TRUE' || t.ShiftBased === 'true') && MVOA.canEditPlantRoundsSection(t.QRTarget, user));
    container.innerHTML = `
      <div class="mvoa-row" style="margin-bottom:10px;">
        <button id="hs-back-home" class="btn-secondary">← Back to Villa Complex Rounds</button>
        <strong>📝 End of Shift Report</strong>
      </div>
      <p class="muted" style="margin:0 0 12px;">Only the shift currently in progress is shown here — end-of-shift notes can't be added for a shift once its window has ended.</p>
      <div id="hs-eos-list"></div>
    `;
    container.querySelector('#hs-back-home').addEventListener('click', () => renderHome(container));

    const listEl = container.querySelector('#hs-eos-list');
    const now = new Date();
    const rows = [];
    dailyTemplates.forEach(t => {
      ['1st', '2nd', '3rd'].forEach(shift => {
        if (!isWithinShiftWindow(shift, now)) return; // prior/future shifts aren't reportable, only the one happening right now
        const log = todaysLogFor(t.TemplateID, shift);
        if (log) rows.push({ template: t, shift, log });
      });
    });
    if (!rows.length) {
      listEl.innerHTML = `<p class="muted">No shift is both currently active and already logged today — the End of Shift Report can only be filled in during ${escapeHtml(shiftWindowLabel(currentShiftNow(now)))} (the ${escapeHtml(shiftLabel(currentShiftNow(now)))} shift window), once that shift's checklist has been submitted.</p>`;
      return;
    }
    listEl.innerHTML = rows.map((r, i) => `
      <div class="mvoa-list-item">
        <strong>${escapeHtml(categoryLabel(r.template.QRTarget))} — ${shiftLabel(r.shift)} Shift</strong>
        <p class="muted" style="margin:4px 0;font-size:0.8rem;">Submitted by ${escapeHtml(r.log.PerformedBy)} · ${formatDate(r.log.Timestamp)}</p>
        <textarea class="hs-eos-notes" data-idx="${i}" rows="3" placeholder="Report any event during this shift…" style="width:100%;box-sizing:border-box;">${escapeHtml(r.log.Notes || '')}</textarea>
        <button class="btn-primary hs-eos-save" data-idx="${i}" style="width:100%;margin-top:6px;">Save</button>
        <p class="error-text hs-eos-error" data-idx="${i}" style="min-height:1em;margin-top:4px;"></p>
      </div>
    `).join('');
    listEl.querySelectorAll('.hs-eos-save').forEach(btn => {
      btn.addEventListener('click', async () => {
        const idx = btn.dataset.idx;
        const row = rows[idx];
        const textarea = listEl.querySelector(`.hs-eos-notes[data-idx="${idx}"]`);
        const errEl = listEl.querySelector(`.hs-eos-error[data-idx="${idx}"]`);
        btn.disabled = true;
        btn.textContent = 'Saving…';
        try {
          const updated = Object.assign({}, row.log, { Notes: textarea.value.trim() });
          await MVOA.sheetsUpdateRow(MVOA.TABS.hsLog, row.log.rowNumber, LOG_COLS.map(c => updated[c] !== undefined ? updated[c] : ''));
          row.log.Notes = updated.Notes; // keep local cache in sync
          errEl.textContent = '';
          btn.textContent = '✓ Saved';
          setTimeout(() => { btn.disabled = false; btn.textContent = 'Save'; }, 1500);
        } catch (e) {
          errEl.textContent = 'Could not save: ' + e.message;
          btn.disabled = false;
          btn.textContent = 'Save';
        }
      });
    });
  }

  // ───────────────────────────────────────────────────────────
  // SHIFT DUTY — one shared weekly roster (not per category/equipment).
  // HSShiftDuty columns: Date (YYYY-MM-DD) | Shift | Name.
  // Only today and the remaining days of the CURRENT week are editable
  // — past days in the week are shown locked, since rewriting history
  // isn't the point (readjustment is for upcoming coverage, e.g. leave).
  // ───────────────────────────────────────────────────────────
  const SHIFT_DUTY_COLS = ['Date', 'Shift', 'Name'];
  function mondayOfWeek(d) {
    const day = d.getDay(); // 0=Sun..6=Sat
    const diff = day === 0 ? 6 : day - 1;
    const m = new Date(d);
    m.setDate(m.getDate() - diff);
    m.setHours(0, 0, 0, 0);
    return m;
  }
  function isoDate(d) {
    return d.getFullYear() + '-' + String(d.getMonth() + 1).padStart(2, '0') + '-' + String(d.getDate()).padStart(2, '0');
  }

  // ───────────────────────────────────────────────────────────
  // GARDENING LOG (ADDED Nov 2026) — replaces the old fixed Zone Rotation
  // checklist. There is no zone rotation and no weekly plan any more: the
  // FM simply logs what was actually done, whenever it is done, on the
  // "Gardening" category's single "Gardening Log" template
  // (CustomScreen = 'GardenLog'). One entry = a date + one or MORE
  // activities picked from a multi-select dropdown (plus an optional
  // free-text "Other"). EACH ticked activity gets its own Location,
  // Remarks, Pass/Fail and fail notes, and is stored as its own row
  // (one row = one activity, like one row of the paper register).
  // Two stages: the FM ISSUES the activity in the morning (date,
  // activity, location, remarks → Status Open), then CLOSES it later
  // that evening / next day by recording Pass or Fail (+ notes if Fail).
  // Several entries per day are fine.
  //
  // Own sheet tab (auto-created on first save): HSGardenLog.
  // Not part of the Due/Overdue machinery at all (CustomScreen templates
  // are skipped there), so there is nothing to be "overdue" for this log.
  // ───────────────────────────────────────────────────────────
  const TAB_HS_GARDEN_LOG = 'HSGardenLog';
  const GARDEN_LOG_COLS = ['EntryID', 'EntryDate', 'Activities', 'OtherText', 'Location', 'Remarks', 'Result', 'FailNotes', 'LoggedBy', 'LoggedAt', 'EditedBy', 'EditedAt', 'Status', 'ClosedBy', 'ClosedAt'];
  const GARDEN_ACTIVITIES = ['Palm Cutting', 'Grass Cutting', 'Green Waste', 'Soil Turning', 'Watering', 'Removal of Weeds', 'Removal of dry Palms'];
  const GARDEN_OTHER_LABEL = 'Other (free text)';
  const GARDEN_MAX_DAYS_AGO = 30; // how far back the date picker allows
  let gardenMonth = null;   // 'YYYY-MM' currently shown in the list
  let gardenEditId = null;  // EntryID being edited in the form, or null for a new entry

  function gEsc(s) { return String(s === undefined || s === null ? '' : s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;'); }
  function gardenActivityList(e) {
    const list = String(e.Activities || '').split('|').map(s => s.trim()).filter(Boolean);
    if (e.OtherText) list.push(e.OtherText);
    return list;
  }
  function gardenMonthLabel(key) {
    const [y, m] = key.split('-').map(Number);
    return new Date(y, m - 1, 1).toLocaleDateString([], { month: 'long', year: 'numeric' });
  }
  // Two-stage entries: issued in the morning (Status 'Open', no Result), then
  // assessed Pass/Fail that evening or next day, which closes them. Rows with
  // no Status but a Result (written before the two-stage change) are Closed.
  function gardenStatus(e) { return e.Status || (e.Result ? 'Closed' : 'Open'); }
  function gardenEntryDate(e) { return String(e.EntryDate || '').slice(0, 10); }
  function gardenSortDesc(a, b) {
    const d = gardenEntryDate(b).localeCompare(gardenEntryDate(a));
    return d || String(b.LoggedAt || '').localeCompare(String(a.LoggedAt || ''));
  }

  async function gardenLoadEntries() {
    try {
      const rows = await MVOA.sheetsRead(TAB_HS_GARDEN_LOG, true);
      return rowsToObjs(rows, GARDEN_LOG_COLS).filter(e => e.EntryID);
    } catch (e) {
      return []; // tab not created yet (first use) — treated as empty
    }
  }

  // Tamil names for the fixed activities, used on the printed work sheet the
  // FM hands to the gardening team. Edit the Tamil text here if the team
  // prefers different wording. Location and Remarks are free text typed by
  // the FM, so they print exactly as entered (they cannot be auto-translated).
  const GARDEN_TAMIL = {
    'Palm Cutting': 'பனை மரம் கத்தரித்தல்',
    'Grass Cutting': 'புல் வெட்டுதல்',
    'Green Waste': 'பசுமைக் கழிவுகள் அகற்றுதல்',
    'Soil Turning': 'மண் கிளறுதல்',
    'Watering': 'தண்ணீர் பாய்ச்சுதல்',
    'Removal of Weeds': 'களை எடுத்தல்',
    'Removal of dry Palms': 'காய்ந்த பனை ஓலைகளை அகற்றுதல்'
  };

  // Printable work sheet of everything issued for one day, in English with
  // the Tamil activity name beside it. Includes open AND already-closed
  // entries for that date (it is the day's issue list), with blank "Done"
  // and "Team signature" columns for the team to fill on paper.
  function printGardenIssued(entries, dateStr) {
    const list = entries.filter(e => gardenEntryDate(e) === dateStr)
      .sort((a, b) => String(a.LoggedAt || '').localeCompare(String(b.LoggedAt || '')));
    const dShow = dateStr.split('-').reverse().join('-');
    const win = window.open('', '_blank');
    if (!win) { alert('Please allow pop-ups for this site to print.'); return; }
    const rowsHtml = list.map((e, i) => {
      const acts = String(e.Activities || '').split('|').map(x => x.trim()).filter(Boolean);
      const actHtml = acts.map(a => `<div>${gEsc(a)}</div><div class="ta">${gEsc(GARDEN_TAMIL[a] || '')}</div>`).join('')
        + (e.OtherText ? `<div>${gEsc(e.OtherText)}</div>` : '');
      return `<tr><td class="c">${i + 1}</td><td>${actHtml}</td><td>${gEsc(e.Location)}</td><td>${gEsc(e.Remarks)}</td><td></td><td></td></tr>`;
    }).join('');
    win.document.write(`
      <html>
      <head>
        <meta charset="utf-8">
        <title>Gardening Work Sheet — ${gEsc(dShow)}</title>
        <style>
          body { font-family: 'Nirmala UI', 'Latha', 'Noto Sans Tamil', -apple-system, Arial, sans-serif; padding: 24px; color: #1f2937; }
          h1 { color: #1d4e6b; font-size: 1.3rem; margin: 0 0 2px; }
          .sub { color: #374151; font-size: 1rem; margin: 0 0 4px; }
          .muted { color: #6b7280; font-size: 0.85rem; margin: 0 0 14px; padding-bottom: 12px; border-bottom: 2px solid #1d4e6b; }
          table { width: 100%; border-collapse: collapse; margin-top: 4px; }
          th, td { border: 1px solid #9aa4ae; padding: 9px 10px; text-align: left; vertical-align: top; font-size: 0.95rem; }
          th { background: #eaf1f6; color: #1d4e6b; font-size: 0.8rem; line-height: 1.35; }
          td.c { text-align: center; width: 34px; }
          .ta { color: #1d4e6b; font-weight: 600; }
          td:nth-child(5) { width: 70px; } td:nth-child(6) { width: 120px; }
          tr { page-break-inside: avoid; }
          .back-btn { display: inline-block; margin-bottom: 16px; padding: 10px 18px; border-radius: 8px; border: none; background: #1d4e6b; color: white; font-size: 0.95rem; font-weight: 600; cursor: pointer; }
          .sign { margin-top: 36px; display: flex; justify-content: space-between; font-size: 0.9rem; }
          .sign div { width: 40%; border-top: 1px solid #1f2937; padding-top: 4px; text-align: center; }
          @media print { .back-btn { display: none; } th, td { -webkit-print-color-adjust: exact; print-color-adjust: exact; } }
          @page { size: portrait; margin: 12mm; }
        </style>
      </head>
      <body>
        <button class="back-btn" id="back-to-app-btn">&larr; Back to App</button>
        <h1>MVOA — Gardening Work Sheet / தோட்டப் பராமரிப்புப் பணிகள்</h1>
        <p class="sub"><strong>Date / தேதி:</strong> ${gEsc(dShow)}</p>
        <p class="muted">Generated ${gEsc(new Date().toLocaleString())}</p>
        <table>
          <thead><tr>
            <th>#</th>
            <th>Activity<br>பணி</th>
            <th>Location<br>இடம்</th>
            <th>Remarks<br>குறிப்புகள்</th>
            <th>Done ✓<br>முடிந்தது</th>
            <th>Team signature<br>கையொப்பம்</th>
          </tr></thead>
          <tbody>${rowsHtml || '<tr><td colspan="6">No activities issued for this date.</td></tr>'}</tbody>
        </table>
        <div class="sign"><div>Issued by (FM) / வழங்கியவர்</div><div>Received by (Team) / பெற்றவர்</div></div>
        <script>
          window.onload = () => { window.print(); };
          document.getElementById('back-to-app-btn').addEventListener('click', () => {
            window.close();
            setTimeout(() => {
              document.body.innerHTML = '<p style="padding:20px;">You can close this tab/window now and return to the MVOA app in your other tab.</p>';
            }, 300);
          });
        </script>
      </body>
      </html>
    `);
    win.document.close();
  }

  async function renderGardenLog(container) {
    const user = MVOA.getUser();
    const canEdit = MVOA.canEditPlantRoundsSection(currentScan.qrTarget, user);
    container.innerHTML = `
      <div class="mvoa-row" style="margin-bottom:10px;">
        <button id="hs-back-scan" class="btn-secondary">← Back</button>
        <strong>🌿 Gardening Log</strong>
      </div>
      <div id="hs-garden-body"><p class="muted">Loading…</p></div>
    `;
    container.querySelector('#hs-back-scan').addEventListener('click', () => renderScanResult(container));
    const bodyEl = container.querySelector('#hs-garden-body');
    const entries = await gardenLoadEntries();

    const today = new Date(); today.setHours(0, 0, 0, 0);
    const todayStr = isoDate(today);
    const minDateStr = isoDate(new Date(today.getTime() - GARDEN_MAX_DAYS_AGO * 86400000));
    const currentMonthKey = todayStr.slice(0, 7);
    const monthKeys = [...new Set(entries.map(e => gardenEntryDate(e).slice(0, 7)).filter(k => /^\d{4}-\d{2}$/.test(k)).concat([currentMonthKey]))].sort().reverse();
    if (!gardenMonth || !monthKeys.includes(gardenMonth)) gardenMonth = currentMonthKey;
    const editing = gardenEditId ? entries.find(e => e.EntryID === gardenEditId) : null;
    if (gardenEditId && !editing) gardenEditId = null;
    const knownLocations = [...new Set(entries.map(e => e.Location).filter(Boolean))].sort();

    // ── entry form. One entry in the sheet = ONE activity with its own
    // location / remarks / pass-fail / fail notes (like one row of the paper
    // register). The FM can tick several activities for the same date; each
    // ticked activity gets its own small block to fill in, and Save writes
    // one row per activity. `drafts` keeps what has been typed in each block
    // so un-ticking and re-ticking an activity doesn't lose it.
    const ALL_KEYS = GARDEN_ACTIVITIES.concat([GARDEN_OTHER_LABEL]);
    const selected = new Set();
    const drafts = {};
    if (editing) {
      const acts = String(editing.Activities || '').split('|').map(s => s.trim()).filter(Boolean);
      const key = acts.length ? acts[0] : GARDEN_OTHER_LABEL;
      selected.add(key);
      drafts[key] = { otherText: editing.OtherText || '', location: editing.Location || '', remarks: editing.Remarks || '', result: editing.Result || '', failNotes: editing.FailNotes || '' };
    }
    const editingClosed = !!(editing && gardenStatus(editing) === 'Closed');
    const draftOf = k => (drafts[k] = drafts[k] || { otherText: '', location: '', remarks: '', result: '', failNotes: '' });
    const formDate = editing ? gardenEntryDate(editing) : todayStr;
    const formMin = formDate < minDateStr ? formDate : minDateStr;
    // Inline styles on every control: the app's global label/input rules
    // otherwise stretch checkboxes and radios across the whole row.
    const ctlStyle = 'width:100%;padding:8px;margin:4px 0 8px;box-sizing:border-box;';
    const fieldLbl = 'font-size:0.85rem;text-align:left;';
    const rowLbl = 'display:flex;align-items:center;justify-content:flex-start;gap:10px;margin:0;padding:7px 0;text-align:left;width:auto;cursor:pointer;';
    const boxStyle = 'width:18px;height:18px;min-width:18px;margin:0;padding:0;flex:none;';
    const formHtml = canEdit ? `
      <div class="card" style="max-width:600px;margin:0 0 16px 0;" id="hs-garden-form-card">
        <h3 style="margin:0 0 10px;color:var(--mvoa-blue);">${editing ? '✏️ Edit entry' : '➕ Issue activity'}</h3>
        ${editing ? '' : '<p class="muted" style="margin:0 0 8px;font-size:0.8rem;">Fill in the work to be done and issue it to the team. Pass / Fail is recorded later, from the Open list below.</p>'}
        <div style="${fieldLbl}">Date</div>
        <input type="date" id="hs-g-date" min="${formMin}" max="${todayStr}" value="${gEsc(formDate)}" style="${ctlStyle}">
        <div style="${fieldLbl}">Description <span class="muted">(${editing ? 'one activity per entry' : 'select one or more — each gets its own details below'})</span></div>
        <details id="hs-g-act" style="border:1px solid #cfd6dd;border-radius:6px;background:#fff;margin:4px 0 10px;">
          <summary id="hs-g-act-sum" style="padding:8px;cursor:pointer;text-align:left;"></summary>
          <div style="padding:2px 12px 6px;border-top:1px solid #e3e8ed;">
            ${ALL_KEYS.map(a => `<label style="${rowLbl}"><input type="checkbox" class="hs-g-act-cb" value="${gEsc(a)}" style="${boxStyle}"><span style="text-align:left;">${gEsc(a)}</span></label>`).join('')}
          </div>
        </details>
        <div id="hs-g-details"></div>
        <p class="error-text" id="hs-g-err" style="min-height:1.2em;margin:4px 0;"></p>
        <div class="mvoa-row" style="gap:8px;justify-content:flex-start;">
          <button id="hs-g-save" class="btn-primary">${editing ? 'Update Entry' : 'Issue Activity'}</button>
          ${editing ? '<button id="hs-g-cancel-edit" class="btn-secondary">Cancel</button>' : ''}
        </div>
      </div>
      <datalist id="hs-g-loc-list">${knownLocations.map(l => `<option value="${gEsc(l)}">`).join('')}</datalist>` : `<p class="muted">View only — you don't have edit access here.</p>`;

    // ── list for the selected month
    const monthEntries = entries.filter(e => gardenEntryDate(e).startsWith(gardenMonth)).sort(gardenSortDesc);
    const rowsHtml = monthEntries.map(e => {
      const isFail = e.Result === 'Fail';
      const isOpen = gardenStatus(e) === 'Open';
      return `<tr>
        <td style="white-space:nowrap;">${gEsc(gardenEntryDate(e).split('-').reverse().join('-'))}</td>
        <td>${gardenActivityList(e).map(gEsc).join(', ')}</td>
        <td>${gEsc(e.Location)}</td>
        <td>${gEsc(e.Remarks)}</td>
        <td style="font-weight:700;color:${isOpen ? '#a15c00' : isFail ? '#b3261e' : '#1e6b33'};">${isOpen ? 'Open' : gEsc(e.Result)}</td>
        <td>${gEsc(isFail ? e.FailNotes : '')}</td>
        <td class="muted" style="font-size:0.78rem;">${gEsc(e.LoggedBy)}<br>${gEsc(formatDate(e.LoggedAt))}${e.ClosedBy ? `<br>✅ ${gEsc(e.ClosedBy)}` : ''}${e.EditedBy ? `<br>✏️ ${gEsc(e.EditedBy)}` : ''}</td>
        <td style="white-space:nowrap;">${canEdit ? `
          <button class="btn-secondary hs-g-edit" data-id="${gEsc(e.EntryID)}" style="font-size:0.72rem;padding:2px 7px;">✏️</button>
          <button class="btn-secondary hs-g-del" data-id="${gEsc(e.EntryID)}" style="font-size:0.72rem;padding:2px 7px;color:#b3261e;border-color:#b3261e;">🗑️</button>` : ''}</td>
      </tr>`;
    }).join('');

    // ── open (issued, not yet assessed) activities — all dates, oldest first
    const openEntries = entries.filter(e => gardenStatus(e) === 'Open').sort((a, b) => gardenSortDesc(b, a));
    const openHtml = !canEdit ? '' : `
      <div class="card" style="max-width:760px;margin:0 0 16px 0;" id="hs-g-open-card">
        <h3 style="margin:0 0 4px;color:#a15c00;">🟡 Open activities <span class="muted" style="font-size:0.85rem;font-weight:400;">(${openEntries.length}) — awaiting Pass / Fail</span></h3>
        <div style="display:flex;flex-wrap:wrap;align-items:center;gap:8px;margin:8px 0 6px;text-align:left;">
          <span style="font-size:0.85rem;">Work sheet for</span>
          <input type="date" id="hs-g-print-date" max="${todayStr}" value="${todayStr}" style="width:auto;padding:5px 8px;margin:0;">
          <button id="hs-g-print-issued" class="btn-secondary" style="font-size:0.85rem;">🖨 Print issued activities (English + தமிழ்)</button>
        </div>
        ${openEntries.length ? '' : '<p class="muted" style="margin:6px 0 0;">Nothing open. Issue an activity above and it will appear here until it is assessed.</p>'}
        ${openEntries.map(e => `
          <div class="hs-g-open-item" data-id="${gEsc(e.EntryID)}" style="border-top:1px solid #e3e8ed;padding:10px 0;text-align:left;">
            <div style="display:flex;justify-content:space-between;gap:8px;flex-wrap:wrap;">
              <div><strong>${gardenActivityList(e).map(gEsc).join(', ')}</strong>
                <span class="muted" style="font-size:0.85rem;"> · ${gEsc(gardenEntryDate(e).split('-').reverse().join('-'))}${gardenEntryDate(e) < todayStr ? ' <span style="color:#b3261e;">(earlier day)</span>' : ''}</span></div>
              <div style="white-space:nowrap;">
                <button class="btn-primary hs-g-close-btn" data-id="${gEsc(e.EntryID)}" style="font-size:0.8rem;padding:4px 10px;">✅ Assess &amp; close</button>
                <button class="btn-secondary hs-g-edit" data-id="${gEsc(e.EntryID)}" style="font-size:0.72rem;padding:2px 7px;">✏️</button>
                <button class="btn-secondary hs-g-del" data-id="${gEsc(e.EntryID)}" style="font-size:0.72rem;padding:2px 7px;color:#b3261e;border-color:#b3261e;">🗑️</button>
              </div>
            </div>
            <div class="muted" style="font-size:0.85rem;">📍 ${gEsc(e.Location)}${e.Remarks ? ' · ' + gEsc(e.Remarks) : ''} · issued by ${gEsc(e.LoggedBy)}</div>
            <div class="hs-g-close-panel" style="display:none;margin-top:8px;padding:10px 12px;border:1px solid #cfd6dd;border-radius:8px;background:#fafbfc;">
              <div style="${fieldLbl}">Result</div>
              <div style="display:flex;gap:28px;align-items:center;margin:2px 0 8px;">
                <label style="${rowLbl}"><input type="radio" class="hs-g-c-res" name="hs-g-c-${gEsc(e.EntryID)}" value="Pass" style="${boxStyle}"><span>Pass</span></label>
                <label style="${rowLbl}"><input type="radio" class="hs-g-c-res" name="hs-g-c-${gEsc(e.EntryID)}" value="Fail" style="${boxStyle}"><span>Fail</span></label>
              </div>
              <div class="hs-g-c-failwrap" style="display:none;">
                <div style="${fieldLbl}">Notes in case of fail <span class="muted">(required)</span></div>
                <textarea class="hs-g-c-fail" rows="2" style="${ctlStyle}"></textarea>
              </div>
              <p class="error-text hs-g-c-err" style="min-height:1.1em;margin:2px 0;"></p>
              <div style="display:flex;gap:8px;">
                <button class="btn-primary hs-g-c-confirm" data-id="${gEsc(e.EntryID)}">Close activity</button>
                <button class="btn-secondary hs-g-c-cancel">Cancel</button>
              </div>
            </div>
          </div>`).join('')}
      </div>`;

    bodyEl.innerHTML = `
      ${formHtml}
      ${openHtml}
      <div class="mvoa-row" style="margin:0 0 8px;flex-wrap:wrap;gap:8px;">
        <label style="margin:0;">Month
          <select id="hs-g-month">${monthKeys.map(k => `<option value="${k}" ${k === gardenMonth ? 'selected' : ''}>${gEsc(gardenMonthLabel(k))}</option>`).join('')}</select>
        </label>
        <button id="hs-g-pdf" class="btn-secondary">🖨 Print to PDF</button>
      </div>
      <div style="overflow-x:auto;">
        <table class="mvoa-table" style="min-width:760px;width:100%;">
          <thead><tr><th>Date</th><th>Description</th><th>Location</th><th>Remarks</th><th>Pass/Fail</th><th>Notes in case of fail</th><th>Entered by</th><th></th></tr></thead>
          <tbody>${rowsHtml || `<tr><td colspan="8" class="muted" style="text-align:center;">No entries for ${gEsc(gardenMonthLabel(gardenMonth))}.</td></tr>`}</tbody>
        </table>
      </div>`;

    bodyEl.querySelector('#hs-g-month').addEventListener('change', (ev) => { gardenMonth = ev.target.value; renderGardenLog(container); });
    bodyEl.querySelector('#hs-g-pdf').addEventListener('click', () => {
      const asc = monthEntries.slice().reverse();
      printTablePdf(`Gardening Log — ${gardenMonthLabel(gardenMonth)}`,
        ['Date', 'Description', 'Location', 'Remarks', 'Pass/Fail', 'Notes in case of fail'],
        asc.map(e => ({
          'Date': gardenEntryDate(e).split('-').reverse().join('-'),
          'Description': gardenActivityList(e).join(', '),
          'Location': e.Location, 'Remarks': e.Remarks, 'Pass/Fail': gardenStatus(e) === 'Open' ? 'Open' : e.Result,
          'Notes in case of fail': e.Result === 'Fail' ? e.FailNotes : ''
        })));
    });
    if (!canEdit) return;

    // ── form wiring
    const actSum = bodyEl.querySelector('#hs-g-act-sum');
    const detailsEl = bodyEl.querySelector('#hs-g-details');
    const cbs = [...bodyEl.querySelectorAll('.hs-g-act-cb')];
    cbs.forEach(c => { c.checked = selected.has(c.value); });

    function renderDetails() {
      const picked = ALL_KEYS.filter(k => selected.has(k));
      actSum.textContent = picked.length ? picked.join(', ') : 'Select one or more…';
      detailsEl.innerHTML = picked.map(k => {
        const i = ALL_KEYS.indexOf(k);
        const d = draftOf(k);
        return `
          <div class="hs-g-detail" data-key="${gEsc(k)}" style="border:1px solid #cfd6dd;border-radius:8px;padding:10px 12px;margin-bottom:10px;background:#fafbfc;">
            <div style="font-weight:700;color:var(--mvoa-blue);margin-bottom:6px;text-align:left;">🌿 ${gEsc(k === GARDEN_OTHER_LABEL ? 'Other' : k)}</div>
            ${k === GARDEN_OTHER_LABEL ? `
              <div style="${fieldLbl}">Describe the work</div>
              <input type="text" class="hs-g-d-other" value="${gEsc(d.otherText)}" style="${ctlStyle}">` : ''}
            <div style="${fieldLbl}">Location</div>
            <input type="text" class="hs-g-d-loc" list="hs-g-loc-list" placeholder="e.g. Near Club House, Zone 3 road side" value="${gEsc(d.location)}" style="${ctlStyle}">
            <div style="${fieldLbl}">Remarks <span class="muted">(optional)</span></div>
            <textarea class="hs-g-d-rem" rows="2" style="${ctlStyle}">${gEsc(d.remarks)}</textarea>
            ${editingClosed ? `
            <div style="${fieldLbl}">Pass / Fail</div>
            <div style="display:flex;gap:28px;align-items:center;margin:2px 0 8px;">
              <label style="${rowLbl}"><input type="radio" class="hs-g-d-res" name="hs-g-r-${i}" value="Pass" ${d.result === 'Pass' ? 'checked' : ''} style="${boxStyle}"><span>Pass</span></label>
              <label style="${rowLbl}"><input type="radio" class="hs-g-d-res" name="hs-g-r-${i}" value="Fail" ${d.result === 'Fail' ? 'checked' : ''} style="${boxStyle}"><span>Fail</span></label>
            </div>
            <div class="hs-g-d-failwrap" style="display:${d.result === 'Fail' ? 'block' : 'none'};">
              <div style="${fieldLbl}">Notes in case of fail <span class="muted">(required)</span></div>
              <textarea class="hs-g-d-fail" rows="2" style="${ctlStyle}">${gEsc(d.failNotes)}</textarea>
            </div>` : ''}
          </div>`;
      }).join('');
      detailsEl.querySelectorAll('.hs-g-detail').forEach(card => {
        const d = draftOf(card.dataset.key);
        const on = (sel, ev, fn) => { const el = card.querySelector(sel); if (el) el.addEventListener(ev, fn); };
        on('.hs-g-d-other', 'input', e => { d.otherText = e.target.value; });
        on('.hs-g-d-loc', 'input', e => { d.location = e.target.value; });
        on('.hs-g-d-rem', 'input', e => { d.remarks = e.target.value; });
        on('.hs-g-d-fail', 'input', e => { d.failNotes = e.target.value; });
        card.querySelectorAll('.hs-g-d-res').forEach(r => r.addEventListener('change', () => {
          d.result = r.value;
          card.querySelector('.hs-g-d-failwrap').style.display = r.value === 'Fail' ? 'block' : 'none';
        }));
      });
    }
    cbs.forEach(c => c.addEventListener('change', () => {
      if (editing) {
        // editing changes ONE existing entry — behave like a single choice
        if (!c.checked) { c.checked = true; return; }
        cbs.forEach(o => { if (o !== c) o.checked = false; });
        selected.clear();
      }
      if (c.checked) selected.add(c.value); else selected.delete(c.value);
      renderDetails();
    }));
    renderDetails();
    const cancelBtn = bodyEl.querySelector('#hs-g-cancel-edit');
    if (cancelBtn) cancelBtn.addEventListener('click', () => { gardenEditId = null; renderGardenLog(container); });

    let isSaving = false;
    bodyEl.querySelector('#hs-g-save').addEventListener('click', async () => {
      if (isSaving) return;
      const errEl = bodyEl.querySelector('#hs-g-err');
      errEl.textContent = '';
      const date = bodyEl.querySelector('#hs-g-date').value;
      const picked = ALL_KEYS.filter(k => selected.has(k));
      if (!date || date > todayStr) { errEl.textContent = 'Please choose a date (not in the future).'; return; }
      if (date < formMin) { errEl.textContent = `Please choose a date within the last ${GARDEN_MAX_DAYS_AGO} days.`; return; }
      if (!picked.length) { errEl.textContent = 'Please select at least one description.'; return; }
      const toSave = [];
      for (const k of picked) {
        const d = draftOf(k);
        const name = k === GARDEN_OTHER_LABEL ? 'Other' : k;
        const otherText = k === GARDEN_OTHER_LABEL ? String(d.otherText || '').trim().replace(/\|/g, '/') : '';
        const location = String(d.location || '').trim();
        const failNotes = String(d.failNotes || '').trim();
        if (k === GARDEN_OTHER_LABEL && !otherText) { errEl.textContent = 'Other: please describe the work.'; return; }
        if (!location) { errEl.textContent = `${name}: please enter the location.`; return; }
        if (editingClosed && !d.result) { errEl.textContent = `${name}: please choose Pass or Fail.`; return; }
        if (editingClosed && d.result === 'Fail' && !failNotes) { errEl.textContent = `${name}: please enter the notes in case of fail.`; return; }
        const item = {
          EntryDate: date, Activities: k === GARDEN_OTHER_LABEL ? '' : k, OtherText: otherText, Location: location,
          Remarks: String(d.remarks || '').trim()
        };
        if (editingClosed) { item.Result = d.result; item.FailNotes = d.result === 'Fail' ? failNotes : ''; }
        else if (!editing) { item.Result = ''; item.FailNotes = ''; item.Status = 'Open'; item.ClosedBy = ''; item.ClosedAt = ''; }
        toSave.push(item);
      }
      isSaving = true;
      const saveBtn = bodyEl.querySelector('#hs-g-save');
      saveBtn.disabled = true; saveBtn.textContent = 'Saving…';
      const labelOf = b => b.Activities || b.OtherText;
      try {
        await MVOA.sheetsEnsureTab(TAB_HS_GARDEN_LOG, GARDEN_LOG_COLS);
        const fresh = await gardenLoadEntries();
        const now = new Date().toISOString();
        if (editing) {
          const cur = fresh.find(e => e.EntryID === editing.EntryID);
          if (!cur) throw new Error('This entry no longer exists — it may have been deleted.');
          const b = toSave[0];
          const updated = Object.assign({}, cur, b, { EditedBy: user.name, EditedAt: now });
          await MVOA.sheetsUpdateRow(TAB_HS_GARDEN_LOG, cur.rowNumber, GARDEN_LOG_COLS.map(c => updated[c] !== undefined ? updated[c] : ''));
          try { await MVOA.logAudit({ module: 'GardenLog', requestId: cur.EntryID, eventType: 'Entry edited', comment: `${date}: ${labelOf(b)}${b.Result ? ' — ' + b.Result : ''}` }); } catch (e) { /* best-effort */ }
        } else {
          const ids = fresh.map(e => e.EntryID);
          for (const b of toSave) {
            const entryId = MVOA.nextId('GRD', ids);
            ids.push(entryId);
            const row = Object.assign({ EntryID: entryId, LoggedBy: user.name, LoggedAt: now, EditedBy: '', EditedAt: '' }, b);
            await MVOA.sheetsAppend(TAB_HS_GARDEN_LOG, GARDEN_LOG_COLS.map(c => row[c] !== undefined ? row[c] : ''));
            try { await MVOA.logAudit({ module: 'GardenLog', requestId: entryId, eventType: 'Activity issued', comment: `${date}: ${labelOf(b)} @ ${b.Location}` }); } catch (e) { /* best-effort */ }
          }
        }
        gardenMonth = date.slice(0, 7);
        gardenEditId = null;
        await renderGardenLog(container);
      } catch (e) {
        errEl.textContent = 'Could not save: ' + e.message;
        isSaving = false;
        saveBtn.disabled = false; saveBtn.textContent = editing ? 'Update Entry' : 'Issue Activity';
      }
    });

    bodyEl.querySelector('#hs-g-print-issued').addEventListener('click', () => {
      const d = bodyEl.querySelector('#hs-g-print-date').value || todayStr;
      printGardenIssued(entries, d);
    });
    bodyEl.querySelectorAll('.hs-g-open-item').forEach(item => {
      const panel = item.querySelector('.hs-g-close-panel');
      const failWrap = item.querySelector('.hs-g-c-failwrap');
      item.querySelector('.hs-g-close-btn').addEventListener('click', () => { panel.style.display = panel.style.display === 'none' ? 'block' : 'none'; });
      item.querySelector('.hs-g-c-cancel').addEventListener('click', () => { panel.style.display = 'none'; });
      item.querySelectorAll('.hs-g-c-res').forEach(r => r.addEventListener('change', () => { failWrap.style.display = r.value === 'Fail' ? 'block' : 'none'; }));
      const confirmBtn = item.querySelector('.hs-g-c-confirm');
      confirmBtn.addEventListener('click', async () => {
        if (confirmBtn.disabled) return;
        const errEl = item.querySelector('.hs-g-c-err');
        errEl.textContent = '';
        const rEl = item.querySelector('.hs-g-c-res:checked');
        const failNotes = item.querySelector('.hs-g-c-fail').value.trim();
        if (!rEl) { errEl.textContent = 'Please choose Pass or Fail.'; return; }
        if (rEl.value === 'Fail' && !failNotes) { errEl.textContent = 'Please enter the notes in case of fail.'; return; }
        confirmBtn.disabled = true; confirmBtn.textContent = 'Closing…';
        try {
          const cur = (await gardenLoadEntries()).find(x => x.EntryID === item.dataset.id);
          if (!cur) throw new Error('This entry no longer exists — it may have been deleted.');
          if (gardenStatus(cur) === 'Closed') throw new Error('This activity was already closed by ' + (cur.ClosedBy || 'someone else') + '.');
          const updated = Object.assign({}, cur, { Result: rEl.value, FailNotes: rEl.value === 'Fail' ? failNotes : '', Status: 'Closed', ClosedBy: user.name, ClosedAt: new Date().toISOString() });
          await MVOA.sheetsUpdateRow(TAB_HS_GARDEN_LOG, cur.rowNumber, GARDEN_LOG_COLS.map(c => updated[c] !== undefined ? updated[c] : ''));
          try { await MVOA.logAudit({ module: 'GardenLog', requestId: cur.EntryID, eventType: 'Activity closed', comment: `${gardenEntryDate(cur)}: ${gardenActivityList(cur).join(', ')} — ${rEl.value}` }); } catch (er) { /* best-effort */ }
          await renderGardenLog(container);
        } catch (er) {
          errEl.textContent = 'Could not close: ' + er.message;
          confirmBtn.disabled = false; confirmBtn.textContent = 'Close activity';
        }
      });
    });
    bodyEl.querySelectorAll('.hs-g-edit').forEach(btn => btn.addEventListener('click', () => {
      gardenEditId = btn.dataset.id;
      renderGardenLog(container).then(() => {
        const card = container.querySelector('#hs-garden-form-card');
        if (card && card.scrollIntoView) card.scrollIntoView({ behavior: 'smooth', block: 'start' });
      });
    }));
    bodyEl.querySelectorAll('.hs-g-del').forEach(btn => btn.addEventListener('click', async () => {
      const e = entries.find(x => x.EntryID === btn.dataset.id);
      if (!e) return;
      if (!confirm(`Delete the ${gardenEntryDate(e).split('-').reverse().join('-')} entry (${gardenActivityList(e).join(', ')})? This cannot be undone.`)) return;
      btn.disabled = true;
      try {
        const cur = (await gardenLoadEntries()).find(x => x.EntryID === e.EntryID);
        if (!cur) throw new Error('This entry no longer exists — it may already have been deleted.');
        await MVOA.sheetsDeleteRows(TAB_HS_GARDEN_LOG, [cur.rowNumber]);
        try { await MVOA.logAudit({ module: 'GardenLog', requestId: cur.EntryID, eventType: 'Entry deleted', comment: `${gardenEntryDate(cur)}: ${gardenActivityList(cur).join(', ')} (logged by ${cur.LoggedBy})` }); } catch (er) { /* best-effort */ }
        if (gardenEditId === cur.EntryID) gardenEditId = null;
        await renderGardenLog(container);
      } catch (er) {
        alert('Could not delete: ' + er.message);
        btn.disabled = false;
      }
    }));
  }

  async function renderShiftDuty(container) {
    container.innerHTML = `
      <div class="mvoa-row" style="margin-bottom:10px;">
        <button id="hs-back-home" class="btn-secondary">← Back to Villa Complex Rounds</button>
        <strong>🗓️ Shift Duty — This Week</strong>
      </div>
      <div id="hs-shiftduty-body"><p class="muted">Loading…</p></div>
    `;
    container.querySelector('#hs-back-home').addEventListener('click', () => renderHome(container));

    const bodyEl = container.querySelector('#hs-shiftduty-body');
    let rows;
    try {
      rows = await MVOA.sheetsRead(MVOA.TABS.hsShiftDuty);
    } catch (e) {
      bodyEl.innerHTML = `<p class="error-text">Could not load: ${e.message}</p>`;
      return;
    }
    const duty = rowsToObjs(rows, SHIFT_DUTY_COLS); // rowNumber tracked for in-place updates

    const today = new Date(); today.setHours(0, 0, 0, 0);
    const now = new Date(); // actual current time — used below to also lock a shift once ITS window has passed today, not just once the whole day has passed
    const monday = mondayOfWeek(today);
    const days = Array.from({ length: 7 }, (_, i) => { const d = new Date(monday); d.setDate(d.getDate() + i); return d; });
    const shifts = ['1st', '2nd', '3rd', 'G'];
    const dayLabels = ['Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday', 'Sunday'];

    function entryFor(dateStr, shift) {
      return duty.find(r => r.Date === dateStr && r.Shift === shift) || null;
    }

    // Same shift clock windows as isWithinShiftWindow elsewhere in this
    // file (1st 7am-2pm, 2nd 2pm-9pm, 3rd 9pm-7am), plus G (General —
    // 9am-5pm), which is this roster's own addition and isn't part of
    // the operational checklist-submission shift system elsewhere in
    // this file. 1st, 2nd, and G all need a same-day check here — each
    // starts and ends within one calendar day, so a day-level lock alone
    // misses "it's 6pm, 1st shift ended hours ago, but 2nd/3rd haven't
    // happened yet." 3rd shift's window for a given date runs into the
    // NEXT calendar day, so by the time it's actually over, that date
    // has already rolled into the past and gets caught by the day-level
    // lock below instead — it deliberately never locks purely from
    // today's clock time.
    function shiftEndedToday(shift) {
      const h = now.getHours() + now.getMinutes() / 60;
      if (shift === '1st') return h >= 14;
      if (shift === '2nd') return h >= 21;
      if (shift === 'G') return h >= 17;
      return false; // 3rd
    }

    const cellsHtml = shifts.map(shift => `
      <tr>
        <td style="font-weight:600;">${shift}${shift === 'G' ? ' <span class="muted" style="font-weight:400;">(9 AM–5 PM)</span>' : ''}</td>
        ${days.map((d, i) => {
          const dateStr = isoDate(d);
          const isToday = d.getTime() === today.getTime();
          const editable = d.getTime() >= today.getTime() && !(isToday && shiftEndedToday(shift));
          const entry = entryFor(dateStr, shift);
          const currentName = entry ? entry.Name : '';
          if (!editable) {
            return `<td class="muted">${escapeHtml(currentName || '—')}</td>`;
          }
          return `<td>
            <input type="text" class="hs-duty-input" data-date="${dateStr}" data-shift="${shift}" value="${escapeHtml(currentName)}" placeholder="Name" style="width:100%;box-sizing:border-box;font-size:0.8rem;padding:4px 6px;">
          </td>`;
        }).join('')}
      </tr>
    `).join('');

    bodyEl.innerHTML = `
      <p class="muted" style="margin:0 0 10px;">Past days this week are locked, and today's 1st/2nd/G shift also locks once that shift's window has ended. The rest of the week can still be adjusted (e.g. for leave/readjustment).</p>
      <div class="card" style="max-width:100%;margin:0;max-height:72vh;overflow:auto;-webkit-overflow-scrolling:touch;">
        <table class="mvoa-table">
          <thead><tr><th>Shift</th>${days.map((d, i) => `<th>${dayLabels[i]}<br><span class="muted" style="font-weight:400;">${d.toLocaleDateString()}</span></th>`).join('')}</tr></thead>
          <tbody>${cellsHtml}</tbody>
        </table>
      </div>
      <button id="hs-duty-save" class="btn-primary" style="margin-top:12px;">Save Roster</button>
      <p class="error-text" id="hs-duty-error"></p>
      <p class="muted" id="hs-duty-saved"></p>
    `;

    bodyEl.querySelector('#hs-duty-save').addEventListener('click', async () => {
      const errEl = bodyEl.querySelector('#hs-duty-error');
      const savedEl = bodyEl.querySelector('#hs-duty-saved');
      const btn = bodyEl.querySelector('#hs-duty-save');
      errEl.textContent = ''; savedEl.textContent = '';
      btn.disabled = true; btn.textContent = 'Saving…';
      try {
        const toUpdate = []; // { rowNumber, row }
        const toAppend = []; // row
        bodyEl.querySelectorAll('.hs-duty-input').forEach(input => {
          const dateStr = input.dataset.date;
          const shift = input.dataset.shift;
          const newName = input.value.trim();
          const existing = entryFor(dateStr, shift);
          const originalName = existing ? existing.Name : '';
          if (newName === originalName) return; // unchanged
          if (existing) {
            toUpdate.push({ rowNumber: existing.rowNumber, row: [dateStr, shift, newName] });
          } else if (newName) {
            toAppend.push([dateStr, shift, newName]);
          }
        });
        for (const u of toUpdate) {
          await MVOA.sheetsUpdateRow(MVOA.TABS.hsShiftDuty, u.rowNumber, u.row);
        }
        if (toAppend.length) await MVOA.sheetsAppendMany(MVOA.TABS.hsShiftDuty, toAppend);
        if (!toUpdate.length && !toAppend.length) {
          savedEl.textContent = 'No changes to save.';
        } else {
          savedEl.textContent = `✓ Saved ${toUpdate.length + toAppend.length} change(s).`;
          renderShiftDuty(container); // refresh so row numbers stay correct for further edits
        }
      } catch (e) {
        errEl.textContent = 'Could not save: ' + e.message;
      }
      btn.disabled = false;
      btn.textContent = 'Save Roster';
    });
  }

  // ───────────────────────────────────────────────────────────
  // AMC & COMPLIANCE — HSAMCAssets columns: AssetID | AssetName |
  // AssetCode | Nature | LastDone | FrequencyMonths | ReminderLeadDays
  // | Active. NextDue and the reminder trigger are always COMPUTED
  // from LastDone+FrequencyMonths (not stored), so they can never go
  // stale. HSAMCLog (AssetID | CompletedDate | CompletedBy |
  // ReportURL) keeps a full history of completions with their
  // attached report, while the asset row's own LastDone always
  // reflects just the most recent one (matching the original sheet's
  // simple flat-table shape).
  // ───────────────────────────────────────────────────────────
  const AMC_COLS = ['AssetID', 'AssetName', 'AssetCode', 'Nature', 'LastDone', 'FrequencyMonths', 'ReminderLeadDays', 'Active', 'ContractStartDate', 'ContractEndDate'];
  const AMC_LOG_COLS = ['LogID', 'AssetID', 'CompletedDate', 'CompletedBy', 'ReportURL'];

  function addMonths(date, months) {
    const d = new Date(date);
    d.setMonth(d.getMonth() + parseInt(months, 10) || 0);
    return d;
  }
  function amcNextDue(asset) {
    const last = new Date(asset.LastDone);
    if (isNaN(last)) return null;
    return addMonths(last, asset.FrequencyMonths);
  }
  function amcDaysUntilDue(asset) {
    const due = amcNextDue(asset);
    if (!due) return null;
    const today = new Date(); today.setHours(0, 0, 0, 0);
    return Math.round((due - today) / (1000 * 60 * 60 * 24));
  }
  const CONTRACT_END_LEAD_DAYS = 14; // fixed lead for contract-expiry flagging, separate from each asset's own ReminderLeadDays (which is for the AMC-due reminder)
  function amcDaysUntilContractEnd(asset) {
    if (!asset.ContractEndDate) return null;
    const end = new Date(asset.ContractEndDate);
    if (isNaN(end)) return null;
    const today = new Date(); today.setHours(0, 0, 0, 0);
    return Math.round((end - today) / (1000 * 60 * 60 * 24));
  }

  async function renderAmcCompliance(container) {
    container.innerHTML = `
      <div class="mvoa-row" style="margin-bottom:10px;">
        <button id="hs-back-home" class="btn-secondary">← Back to Villa Complex Rounds</button>
        <strong>📋 AMC &amp; Compliance</strong>
      </div>
      <div id="hs-amc-body"><p class="muted">Loading…</p></div>
    `;
    container.querySelector('#hs-back-home').addEventListener('click', () => renderHome(container));

    const bodyEl = container.querySelector('#hs-amc-body');
    let rows;
    try {
      rows = await MVOA.sheetsRead(MVOA.TABS.hsAmcAssets);
    } catch (e) {
      bodyEl.innerHTML = `<p class="error-text">Could not load: ${e.message}</p>`;
      return;
    }
    const assets = rowsToObjs(rows, AMC_COLS).filter(a => a.Active === 'TRUE' || a.Active === 'true');

    const dueSoon = assets.filter(a => {
      const days = amcDaysUntilDue(a);
      return days !== null && days <= (parseInt(a.ReminderLeadDays, 10) || 0);
    }).sort((a, b) => amcDaysUntilDue(a) - amcDaysUntilDue(b));

    const contractsExpiringSoon = assets.filter(a => {
      const days = amcDaysUntilContractEnd(a);
      return days !== null && days <= CONTRACT_END_LEAD_DAYS;
    }).sort((a, b) => amcDaysUntilContractEnd(a) - amcDaysUntilContractEnd(b));

    bodyEl.innerHTML = `
      ${dueSoon.length ? `
        <div class="card" style="max-width:100%;margin:0 0 16px 0;border:2px solid #b3261e;">
          <h3 style="margin:0 0 8px;color:#b3261e;">⚠️ Due Soon / Overdue</h3>
          ${dueSoon.map(a => {
            const days = amcDaysUntilDue(a);
            return `<p style="margin:4px 0;">${escapeHtml(a.AssetName)} (${escapeHtml(a.AssetCode)}) — ${days < 0 ? `<strong style="color:#b3261e;">Overdue by ${-days} day(s)</strong>` : `due in ${days} day(s)`}</p>`;
          }).join('')}
        </div>
      ` : ''}
      ${contractsExpiringSoon.length ? `
        <div class="card" style="max-width:100%;margin:0 0 16px 0;border:2px solid #b3261e;">
          <h3 style="margin:0 0 8px;color:#b3261e;">📄 Contract Expiring Soon</h3>
          ${contractsExpiringSoon.map(a => {
            const days = amcDaysUntilContractEnd(a);
            return `<p style="margin:4px 0;">${escapeHtml(a.AssetName)} (${escapeHtml(a.AssetCode)}) — ${days < 0 ? `<strong style="color:#b3261e;">Expired ${-days} day(s) ago</strong>` : `expires in ${days} day(s)`}</p>`;
          }).join('')}
        </div>
      ` : ''}
      <div class="mvoa-row" style="margin-bottom:10px;">
        <p class="muted" style="margin:0;">${assets.length} asset(s) tracked</p>
        <button id="hs-amc-add-btn" class="btn-secondary">+ Add New Asset</button>
      </div>
      <div id="hs-amc-add-form"></div>
      <div class="card" style="max-width:100%;margin:0;max-height:72vh;overflow:auto;-webkit-overflow-scrolling:touch;">
        <table class="mvoa-table">
          <thead><tr><th>Asset Name</th><th>Asset Code</th><th>Nature</th><th>Last Done</th><th>Next Due</th><th>Status</th><th>Contract End</th><th></th></tr></thead>
          <tbody>
            ${assets.map(a => {
              const due = amcNextDue(a);
              const days = amcDaysUntilDue(a);
              const statusHtml = days === null ? '<span class="muted">—</span>'
                : days < 0 ? `<span style="color:#b3261e;font-weight:700;">Overdue ${-days}d</span>`
                : days <= (parseInt(a.ReminderLeadDays, 10) || 0) ? `<span style="color:#b3261e;font-weight:700;">Due in ${days}d</span>`
                : `<span style="color:green;">OK (${days}d)</span>`;
              const contractDays = amcDaysUntilContractEnd(a);
              const contractHtml = !a.ContractEndDate ? '<span class="muted">—</span>'
                : contractDays < 0 ? `<span style="color:#b3261e;font-weight:700;">Expired</span>`
                : contractDays <= CONTRACT_END_LEAD_DAYS ? `<span style="color:#b3261e;font-weight:700;">${new Date(a.ContractEndDate).toLocaleDateString()} (${contractDays}d)</span>`
                : new Date(a.ContractEndDate).toLocaleDateString();
              return `<tr>
                <td>${escapeHtml(a.AssetName)}</td>
                <td>${escapeHtml(a.AssetCode)}</td>
                <td>${escapeHtml(a.Nature)}</td>
                <td>${a.LastDone ? new Date(a.LastDone).toLocaleDateString() : '—'}</td>
                <td>${due ? due.toLocaleDateString() : '—'}</td>
                <td>${statusHtml}</td>
                <td>${contractHtml}</td>
                <td>
                  <button class="btn-primary hs-amc-done-btn" data-asset-id="${a.AssetID}" style="font-size:0.8rem;padding:4px 10px;margin:0 0 4px 0;">✓ Mark Done</button>
                  <button class="btn-secondary hs-amc-history-btn" data-asset-id="${a.AssetID}" style="font-size:0.8rem;padding:4px 10px;margin:0 0 4px 0;">🕘 History</button>
                  <button class="btn-secondary hs-amc-edit-btn" data-asset-id="${a.AssetID}" style="font-size:0.8rem;padding:4px 10px;margin:0;">✏️ Edit</button>
                </td>
              </tr>`;
            }).join('')}
          </tbody>
        </table>
      </div>
    `;

    bodyEl.querySelector('#hs-amc-add-btn').addEventListener('click', () => renderAmcAddForm(bodyEl.querySelector('#hs-amc-add-form'), container));
    bodyEl.querySelectorAll('.hs-amc-done-btn').forEach(btn => {
      btn.addEventListener('click', () => openAmcMarkDoneDialog(btn.dataset.assetId, assets, container));
    });
    bodyEl.querySelectorAll('.hs-amc-history-btn').forEach(btn => {
      btn.addEventListener('click', () => openAmcHistoryDialog(btn.dataset.assetId, assets, container));
    });
    bodyEl.querySelectorAll('.hs-amc-edit-btn').forEach(btn => {
      btn.addEventListener('click', () => openAmcEditDialog(btn.dataset.assetId, assets, container));
    });
  }

  // History modal — every past completion for one asset, newest first,
  // pulled straight from HSAMCLog (never overwritten; Mark Done always
  // appends there, only HSAMCAssets.LastDone gets updated in place).
  //
  // REVISED Oct 2026 per explicit report: "by mistake the AMC for DG set
  // was closed instead by attaching the reports instead of Grundfoss
  // pumps. Can we provide an edit feature to correct such mistakes" — a
  // mistaken Mark Done (wrong asset, wrong date, or the wrong report
  // attached) previously had no fix short of editing the Google Sheet
  // directly. Now each entry gets ✏️ Edit (reassign the asset, change the
  // date, swap the attachments) and 🗑️ Delete (remove it outright), both
  // routed through recomputeAmcLastDone afterward so HSAMCAssets.LastDone
  // — and therefore the Due/Overdue table — is never left pointing at a
  // completion that's since been corrected or removed.
  async function openAmcHistoryDialog(assetId, assets, container) {
    const asset = assets.find(a => a.AssetID === assetId);
    if (!asset) return;
    const modal = document.createElement('div');
    modal.className = 'ops-qr-modal';
    modal.innerHTML = `
      <div class="ops-qr-box" style="text-align:left;">
        <h3>History: ${escapeHtml(asset.AssetName)}</h3>
        <div id="hs-amc-history-body"><p class="muted">Loading…</p></div>
        <button id="hs-amc-history-close" class="btn-secondary" style="margin-top:10px;">Close</button>
      </div>
    `;
    document.body.appendChild(modal);
    modal.querySelector('#hs-amc-history-close').addEventListener('click', () => modal.remove());

    const bodyEl = modal.querySelector('#hs-amc-history-body');

    async function loadAndRender() {
      bodyEl.innerHTML = `<p class="muted">Loading…</p>`;
      try {
        const logRows = await MVOA.sheetsRead(MVOA.TABS.hsAmcLog);
        const entries = rowsToObjs(logRows, AMC_LOG_COLS)
          .filter(l => l.AssetID === assetId)
          .sort((a, b) => b.CompletedDate.localeCompare(a.CompletedDate));
        bodyEl.innerHTML = entries.length
          ? entries.map(l => {
              const attachments = parseReportUrls(l.ReportURL);
              const links = attachments.length
                ? attachments.map(a => `<a href="${escapeHtml(a.url)}" target="_blank" rel="noopener">${a.kind === 'PHOTO' ? '📷' : a.kind === 'DOC' ? '📄' : '📎'} View ${a.kind === 'PHOTO' ? 'photo' : a.kind === 'DOC' ? 'document' : 'report'}</a>`).join(' &nbsp; ')
                : '<span class="muted">No report attached</span>';
              return `
              <div style="margin:6px 0;padding-bottom:6px;border-bottom:1px solid #eee;">
                <p style="margin:0;">
                  ${new Date(l.CompletedDate).toLocaleDateString()} — ${escapeHtml(l.CompletedBy)}<br>
                  ${links}
                </p>
                <div style="margin-top:4px;">
                  <button class="btn-secondary hs-amc-log-edit-btn" data-log-id="${escapeHtml(l.LogID)}" style="font-size:0.78rem;padding:3px 8px;margin:0 6px 0 0;">✏️ Edit</button>
                  <button class="btn-secondary hs-amc-log-delete-btn" data-log-id="${escapeHtml(l.LogID)}" style="font-size:0.78rem;padding:3px 8px;margin:0;color:#b3261e;border-color:#b3261e;">🗑️ Delete</button>
                </div>
              </div>
            `;
            }).join('')
          : '<p class="muted">No completions logged yet.</p>';
        bodyEl.querySelectorAll('.hs-amc-log-edit-btn').forEach(btn => {
          btn.addEventListener('click', () => {
            const log = entries.find(l => l.LogID === btn.dataset.logId);
            if (log) openAmcLogEditDialog(log, assets, container, loadAndRender);
          });
        });
        bodyEl.querySelectorAll('.hs-amc-log-delete-btn').forEach(btn => {
          btn.addEventListener('click', () => {
            const log = entries.find(l => l.LogID === btn.dataset.logId);
            if (log) deleteAmcLogEntry(log, container, loadAndRender);
          });
        });
      } catch (e) {
        bodyEl.innerHTML = `<p class="error-text">Could not load history: ${e.message}</p>`;
      }
    }
    await loadAndRender();
  }

  // Recomputes HSAMCAssets.LastDone for one asset purely from its own
  // remaining HSAMCLog history (the most recent CompletedDate among
  // whatever entries are left for it) — called after an edit reassigns a
  // log entry away from/to an asset, or a delete removes one outright, so
  // a correction is reflected immediately in the Due/Overdue table
  // instead of leaving LastDone pointing at a completion that no longer
  // belongs there. Blank (not "today", not left stale) when no log
  // entries remain for this asset at all.
  async function recomputeAmcLastDone(assetId) {
    const [assetRows, logRows] = await Promise.all([
      MVOA.sheetsRead(MVOA.TABS.hsAmcAssets),
      MVOA.sheetsRead(MVOA.TABS.hsAmcLog)
    ]);
    const assetObjs = rowsToObjs(assetRows, AMC_COLS);
    const asset = assetObjs.find(a => a.AssetID === assetId);
    if (!asset) return;
    const entries = rowsToObjs(logRows, AMC_LOG_COLS).filter(l => l.AssetID === assetId);
    const latest = entries.length
      ? entries.reduce((max, l) => (l.CompletedDate > max ? l.CompletedDate : max), entries[0].CompletedDate)
      : '';
    if (latest === asset.LastDone) return; // already correct — skip the write
    const updated = Object.assign({}, asset, { LastDone: latest });
    await MVOA.sheetsUpdateRow(MVOA.TABS.hsAmcAssets, asset.rowNumber, AMC_COLS.map(c => updated[c] !== undefined ? updated[c] : ''));
  }

  // Edit dialog for one existing HSAMCLog entry — lets the Asset it's
  // attributed to be corrected (the exact DG Set / Grundfos pumps mix-up
  // reported), along with its date and attached docs/photos. Reuses the
  // same doc/photo picker shape as Mark Done (3 of each max), pre-loaded
  // with whatever's already attached so nothing already on file is lost
  // unless explicitly removed.
  function openAmcLogEditDialog(log, assets, container, onDone) {
    const existing = parseReportUrls(log.ReportURL);
    let docs = existing.filter(a => a.kind === 'DOC').map(a => ({ existing: true, url: a.url, name: a.url.split('/').pop() }));
    let photos = existing.filter(a => a.kind === 'PHOTO').map(a => ({ existing: true, url: a.url, name: a.url.split('/').pop() }));
    // Anything saved before the DOC::/PHOTO:: tagging existed (plain
    // REPORT kind) is shown and kept as-is under "Other attachments" —
    // editable only by removing it outright, since there's no "kind" to
    // sort it back into on re-save.
    let others = existing.filter(a => a.kind !== 'DOC' && a.kind !== 'PHOTO').map(a => ({ existing: true, url: a.url, name: a.url.split('/').pop() }));

    const modal = document.createElement('div');
    modal.className = 'ops-qr-modal';
    modal.innerHTML = `
      <div class="ops-qr-box" style="text-align:left;">
        <h3>Edit Completion Entry</h3>
        <label>Asset
          <select id="hs-amc-logedit-asset">
            ${assets.map(a => `<option value="${escapeHtml(a.AssetID)}" ${a.AssetID === log.AssetID ? 'selected' : ''}>${escapeHtml(a.AssetName)} (${escapeHtml(a.AssetCode)})</option>`).join('')}
          </select>
        </label>
        <label>Completed Date
          <input type="date" id="hs-amc-logedit-date" value="${escapeHtml(log.CompletedDate)}">
        </label>
        <div id="hs-amc-logedit-docs-list" style="margin-top:10px;"></div>
        <button id="hs-amc-logedit-doc-btn" class="btn-secondary" style="width:100%;">📄 Attach Document (up to 3)</button>
        <div id="hs-amc-logedit-photos-list" style="margin-top:10px;"></div>
        <button id="hs-amc-logedit-photo-btn" class="btn-secondary" style="width:100%;margin-top:6px;">📷 Attach Photo (up to 3)</button>
        <div id="hs-amc-logedit-others-list" style="margin-top:10px;"></div>
        <button id="hs-amc-logedit-save" class="btn-primary" style="margin-top:10px;">Save</button>
        <button id="hs-amc-logedit-cancel" class="btn-secondary">Cancel</button>
        <p class="error-text" id="hs-amc-logedit-error"></p>
      </div>
    `;
    document.body.appendChild(modal);

    function renderLists() {
      modal.querySelector('#hs-amc-logedit-docs-list').innerHTML = docs.map((d, i) =>
        `<p class="muted" style="margin:2px 0;">📄 ${d.existing ? `<a href="${escapeHtml(d.url)}" target="_blank" rel="noopener">${escapeHtml(d.name)}</a>` : escapeHtml(d.name)} <a href="#" class="hs-amc-logedit-remove-doc" data-idx="${i}">✕</a></p>`).join('');
      modal.querySelector('#hs-amc-logedit-photos-list').innerHTML = photos.map((p, i) =>
        `<p class="muted" style="margin:2px 0;">📷 ${p.existing ? `<a href="${escapeHtml(p.url)}" target="_blank" rel="noopener">${escapeHtml(p.name)}</a>` : escapeHtml(p.name)} <a href="#" class="hs-amc-logedit-remove-photo" data-idx="${i}">✕</a></p>`).join('');
      modal.querySelector('#hs-amc-logedit-others-list').innerHTML = others.map((o, i) =>
        `<p class="muted" style="margin:2px 0;">📎 <a href="${escapeHtml(o.url)}" target="_blank" rel="noopener">${escapeHtml(o.name)}</a> <a href="#" class="hs-amc-logedit-remove-other" data-idx="${i}">✕</a></p>`).join('');
      modal.querySelector('#hs-amc-logedit-doc-btn').disabled = docs.length >= 3;
      modal.querySelector('#hs-amc-logedit-photo-btn').disabled = photos.length >= 3;
      modal.querySelectorAll('.hs-amc-logedit-remove-doc').forEach(el => el.addEventListener('click', (e) => { e.preventDefault(); docs.splice(+el.dataset.idx, 1); renderLists(); }));
      modal.querySelectorAll('.hs-amc-logedit-remove-photo').forEach(el => el.addEventListener('click', (e) => { e.preventDefault(); photos.splice(+el.dataset.idx, 1); renderLists(); }));
      modal.querySelectorAll('.hs-amc-logedit-remove-other').forEach(el => el.addEventListener('click', (e) => { e.preventDefault(); others.splice(+el.dataset.idx, 1); renderLists(); }));
    }

    modal.querySelector('#hs-amc-logedit-cancel').addEventListener('click', () => modal.remove());
    modal.querySelector('#hs-amc-logedit-doc-btn').addEventListener('click', async () => {
      if (docs.length >= 3) return;
      const a = await MVOA.pickAttachment({ photoOnly: false, useCamera: false });
      if (a) { docs.push(a); renderLists(); }
    });
    modal.querySelector('#hs-amc-logedit-photo-btn').addEventListener('click', async () => {
      if (photos.length >= 3) return;
      const a = await MVOA.pickAttachment({ photoOnly: true, useCamera: false });
      if (a) { photos.push(a); renderLists(); }
    });
    modal.querySelector('#hs-amc-logedit-save').addEventListener('click', async () => {
      const errEl = modal.querySelector('#hs-amc-logedit-error');
      const newAssetId = modal.querySelector('#hs-amc-logedit-asset').value;
      const dateVal = modal.querySelector('#hs-amc-logedit-date').value;
      if (!newAssetId || !dateVal) { errEl.textContent = 'Please pick an asset and a date.'; return; }
      const newAsset = assets.find(a => a.AssetID === newAssetId);
      if (!newAsset) { errEl.textContent = 'Could not find that asset.'; return; }
      const saveBtn = modal.querySelector('#hs-amc-logedit-save');
      saveBtn.disabled = true;
      saveBtn.textContent = 'Saving…';
      try {
        const urlParts = [];
        for (const o of others) urlParts.push(o.url); // untagged legacy entries kept as-is
        for (let i = 0; i < docs.length; i++) {
          if (docs[i].existing) { urlParts.push(`DOC::${docs[i].url}`); continue; }
          saveBtn.textContent = `Uploading document ${i + 1}/${docs.length}…`;
          const url = await MVOA.uploadPhotoToDrive(docs[i].file, `AMC_${newAsset.AssetCode}_${dateVal}_doc${i + 1}_${docs[i].name}`);
          urlParts.push(`DOC::${url}`);
        }
        for (let i = 0; i < photos.length; i++) {
          if (photos[i].existing) { urlParts.push(`PHOTO::${photos[i].url}`); continue; }
          saveBtn.textContent = `Uploading photo ${i + 1}/${photos.length}…`;
          const url = await MVOA.uploadPhotoToDrive(photos[i].file, `AMC_${newAsset.AssetCode}_${dateVal}_photo${i + 1}_${photos[i].name}`);
          urlParts.push(`PHOTO::${url}`);
        }
        const reportUrl = urlParts.join('|');
        const oldAssetId = log.AssetID;
        const updatedLog = Object.assign({}, log, { AssetID: newAssetId, CompletedDate: dateVal, ReportURL: reportUrl });
        await MVOA.sheetsUpdateRow(MVOA.TABS.hsAmcLog, log.rowNumber, AMC_LOG_COLS.map(c => updatedLog[c] !== undefined ? updatedLog[c] : ''));
        await MVOA.logAudit({ module: 'AMC', requestId: log.LogID, eventType: 'Completion entry edited', comment: oldAssetId !== newAssetId ? `Reassigned ${oldAssetId} → ${newAssetId}` : '' });
        // Recompute LastDone for whichever asset(s) this touches — both
        // sides of a reassignment (the entry it just left, and the one it
        // now belongs to), or just the one asset if only the date/
        // attachments changed.
        await recomputeAmcLastDone(oldAssetId);
        if (newAssetId !== oldAssetId) await recomputeAmcLastDone(newAssetId);
        modal.remove();
        await renderAmcCompliance(container);
        if (onDone) await onDone();
      } catch (e) {
        errEl.textContent = 'Could not save: ' + e.message;
        saveBtn.disabled = false;
        saveBtn.textContent = 'Save';
      }
    });
    renderLists();
  }

  // Deletes one HSAMCLog entry outright (e.g. a Mark Done logged against
  // the wrong asset with nothing worth keeping, rather than one that just
  // needs reassigning — see openAmcLogEditDialog for that case) and
  // recomputes the asset's LastDone from whatever history remains.
  async function deleteAmcLogEntry(log, container, onDone) {
    if (!confirm(`Delete this completion entry (${new Date(log.CompletedDate).toLocaleDateString()} — ${log.CompletedBy})? This cannot be undone.`)) return;
    try {
      await MVOA.sheetsDeleteRows(MVOA.TABS.hsAmcLog, [log.rowNumber]);
      await MVOA.logAudit({ module: 'AMC', requestId: log.LogID, eventType: 'Completion entry deleted', comment: `${log.AssetID} — ${log.CompletedDate}` });
      await recomputeAmcLastDone(log.AssetID);
      await renderAmcCompliance(container);
      if (onDone) await onDone();
    } catch (e) {
      alert('Could not delete: ' + e.message);
    }
  }

  function openAmcEditDialog(assetId, assets, container) {
    const asset = assets.find(a => a.AssetID === assetId);
    if (!asset) return;
    const modal = document.createElement('div');
    modal.className = 'ops-qr-modal';
    modal.innerHTML = `
      <div class="ops-qr-box" style="text-align:left;">
        <h3>Edit Asset: ${escapeHtml(asset.AssetName)}</h3>
        <label>Asset Name <input type="text" id="hs-amc-edit-name" value="${escapeHtml(asset.AssetName)}"></label>
        <label>Asset Code <input type="text" id="hs-amc-edit-code" value="${escapeHtml(asset.AssetCode)}"></label>
        <label>Nature (e.g. AMC, Fitness Check) <input type="text" id="hs-amc-edit-nature" value="${escapeHtml(asset.Nature)}"></label>
        <label>Frequency (months) <input type="number" id="hs-amc-edit-freq" value="${escapeHtml(asset.FrequencyMonths)}"></label>
        <label>Reminder Lead (days) <input type="number" id="hs-amc-edit-lead" value="${escapeHtml(asset.ReminderLeadDays)}"></label>
        <label>Contract Start Date <input type="date" id="hs-amc-edit-cstart" value="${asset.ContractStartDate ? isoDate(new Date(asset.ContractStartDate)) : ''}"></label>
        <label>Contract End Date <input type="date" id="hs-amc-edit-cend" value="${asset.ContractEndDate ? isoDate(new Date(asset.ContractEndDate)) : ''}"></label>
        <button id="hs-amc-edit-save" class="btn-primary" style="margin-top:10px;">Save</button>
        <button id="hs-amc-edit-cancel" class="btn-secondary">Cancel</button>
        <p class="error-text" id="hs-amc-edit-error"></p>
      </div>
    `;
    document.body.appendChild(modal);

    modal.querySelector('#hs-amc-edit-cancel').addEventListener('click', () => modal.remove());
    modal.querySelector('#hs-amc-edit-save').addEventListener('click', async () => {
      const errEl = modal.querySelector('#hs-amc-edit-error');
      const name = modal.querySelector('#hs-amc-edit-name').value.trim();
      const code = modal.querySelector('#hs-amc-edit-code').value.trim();
      const nature = modal.querySelector('#hs-amc-edit-nature').value.trim();
      const freq = modal.querySelector('#hs-amc-edit-freq').value;
      const lead = modal.querySelector('#hs-amc-edit-lead').value;
      const cstart = modal.querySelector('#hs-amc-edit-cstart').value;
      const cend = modal.querySelector('#hs-amc-edit-cend').value;
      if (!name || !code || !freq) {
        errEl.textContent = 'Please fill in at least Name, Code, and Frequency.';
        return;
      }
      const saveBtn = modal.querySelector('#hs-amc-edit-save');
      saveBtn.disabled = true;
      saveBtn.textContent = 'Saving…';
      try {
        const updated = Object.assign({}, asset, {
          AssetName: name,
          AssetCode: code,
          Nature: nature,
          FrequencyMonths: freq,
          ReminderLeadDays: lead,
          ContractStartDate: cstart,
          ContractEndDate: cend
        });
        await MVOA.sheetsUpdateRow(MVOA.TABS.hsAmcAssets, asset.rowNumber, AMC_COLS.map(c => updated[c] !== undefined ? updated[c] : ''));
        modal.remove();
        renderAmcCompliance(container);
      } catch (e) {
        errEl.textContent = 'Could not save: ' + e.message;
        saveBtn.disabled = false;
        saveBtn.textContent = 'Save';
      }
    });
  }

  function renderAmcAddForm(formEl, container) {
    formEl.innerHTML = `
      <div class="card" style="max-width:420px;margin:0 0 16px 0;">
        <label>Asset Name <input type="text" id="hs-amc-new-name"></label>
        <label>Asset Code <input type="text" id="hs-amc-new-code"></label>
        <label>Nature (e.g. AMC, Fitness Check) <input type="text" id="hs-amc-new-nature"></label>
        <label>Last Done <input type="date" id="hs-amc-new-lastdone"></label>
        <label>Frequency (months) <input type="number" id="hs-amc-new-freq" value="2"></label>
        <label>Reminder Lead (days) <input type="number" id="hs-amc-new-lead" value="14"></label>
        <label>Contract Start Date (optional) <input type="date" id="hs-amc-new-cstart"></label>
        <label>Contract End Date (optional) <input type="date" id="hs-amc-new-cend"></label>
        <button id="hs-amc-new-save" class="btn-primary" style="width:100%;margin-top:8px;">Add Asset</button>
        <p class="error-text" id="hs-amc-new-error"></p>
      </div>
    `;
    formEl.querySelector('#hs-amc-new-save').addEventListener('click', async () => {
      const errEl = formEl.querySelector('#hs-amc-new-error');
      const name = formEl.querySelector('#hs-amc-new-name').value.trim();
      const code = formEl.querySelector('#hs-amc-new-code').value.trim();
      const nature = formEl.querySelector('#hs-amc-new-nature').value.trim();
      const lastDone = formEl.querySelector('#hs-amc-new-lastdone').value;
      const freq = formEl.querySelector('#hs-amc-new-freq').value;
      const lead = formEl.querySelector('#hs-amc-new-lead').value;
      const cstart = formEl.querySelector('#hs-amc-new-cstart').value;
      const cend = formEl.querySelector('#hs-amc-new-cend').value;
      if (!name || !code || !lastDone || !freq) {
        errEl.textContent = 'Please fill in at least Name, Code, Last Done, and Frequency.';
        return;
      }
      try {
        const existingRows = await MVOA.sheetsRead(MVOA.TABS.hsAmcAssets);
        const existingIds = existingRows.slice(1).map(r => r[0]).filter(Boolean);
        const assetId = MVOA.nextId('AMC', existingIds);
        await MVOA.sheetsAppend(MVOA.TABS.hsAmcAssets, [assetId, name, code, nature, lastDone, freq, lead, 'TRUE', cstart, cend]);
        formEl.innerHTML = '';
        renderAmcCompliance(container);
      } catch (e) {
        errEl.textContent = 'Could not save: ' + e.message;
      }
    });
  }

  function openAmcMarkDoneDialog(assetId, assets, container) {
    const asset = assets.find(a => a.AssetID === assetId);
    if (!asset) return;
    const modal = document.createElement('div');
    modal.className = 'ops-qr-modal';
    modal.innerHTML = `
      <div class="ops-qr-box" style="text-align:left;">
        <h3>Mark Done: ${escapeHtml(asset.AssetName)}</h3>
        <label>Completed Date
          <input type="date" id="hs-amc-done-date" value="${isoDate(new Date())}">
        </label>
        <div id="hs-amc-done-docs-list" style="margin-top:10px;"></div>
        <button id="hs-amc-done-doc-btn" class="btn-secondary" style="width:100%;">📄 Attach Document (up to 3)</button>
        <div id="hs-amc-done-photos-list" style="margin-top:10px;"></div>
        <button id="hs-amc-done-photo-btn" class="btn-secondary" style="width:100%;margin-top:6px;">📷 Attach Photo (up to 3)</button>
        <button id="hs-amc-done-save" class="btn-primary" style="margin-top:10px;">Save</button>
        <button id="hs-amc-done-cancel" class="btn-secondary">Cancel</button>
        <p class="error-text" id="hs-amc-done-error"></p>
      </div>
    `;
    document.body.appendChild(modal);
    // Up to 3 of each kind — stored together as a single "|"-joined
    // ReportURL string, each entry tagged "DOC::url" / "PHOTO::url" so
    // the History modal can label and icon them correctly. Older
    // single-attachment log rows (no "::" tag) still render fine —
    // parseReportUrls falls back to a generic link for those.
    let docs = [], photos = [];

    function renderAttachLists() {
      modal.querySelector('#hs-amc-done-docs-list').innerHTML = docs.map((d, i) =>
        `<p class="muted" style="margin:2px 0;">📄 ${escapeHtml(d.name)} <a href="#" class="hs-amc-remove-doc" data-idx="${i}">✕</a></p>`).join('');
      modal.querySelector('#hs-amc-done-photos-list').innerHTML = photos.map((p, i) =>
        `<p class="muted" style="margin:2px 0;">📷 ${escapeHtml(p.name)} <a href="#" class="hs-amc-remove-photo" data-idx="${i}">✕</a></p>`).join('');
      modal.querySelector('#hs-amc-done-doc-btn').disabled = docs.length >= 3;
      modal.querySelector('#hs-amc-done-photo-btn').disabled = photos.length >= 3;
      modal.querySelectorAll('.hs-amc-remove-doc').forEach(el => el.addEventListener('click', (e) => { e.preventDefault(); docs.splice(+el.dataset.idx, 1); renderAttachLists(); }));
      modal.querySelectorAll('.hs-amc-remove-photo').forEach(el => el.addEventListener('click', (e) => { e.preventDefault(); photos.splice(+el.dataset.idx, 1); renderAttachLists(); }));
    }

    modal.querySelector('#hs-amc-done-cancel').addEventListener('click', () => modal.remove());
    modal.querySelector('#hs-amc-done-doc-btn').addEventListener('click', async () => {
      if (docs.length >= 3) return;
      const a = await MVOA.pickAttachment({ photoOnly: false, useCamera: false });
      if (a) { docs.push(a); renderAttachLists(); }
    });
    modal.querySelector('#hs-amc-done-photo-btn').addEventListener('click', async () => {
      if (photos.length >= 3) return;
      const a = await MVOA.pickAttachment({ photoOnly: true, useCamera: false });
      if (a) { photos.push(a); renderAttachLists(); }
    });
    modal.querySelector('#hs-amc-done-save').addEventListener('click', async () => {
      const errEl = modal.querySelector('#hs-amc-done-error');
      const dateVal = modal.querySelector('#hs-amc-done-date').value;
      if (!dateVal) { errEl.textContent = 'Please pick a date.'; return; }
      const saveBtn = modal.querySelector('#hs-amc-done-save');
      saveBtn.disabled = true;
      saveBtn.textContent = 'Saving…';
      try {
        const urlParts = [];
        for (let i = 0; i < docs.length; i++) {
          saveBtn.textContent = `Uploading document ${i + 1}/${docs.length}…`;
          const url = await MVOA.uploadPhotoToDrive(docs[i].file, `AMC_${asset.AssetCode}_${dateVal}_doc${i + 1}_${docs[i].name}`);
          urlParts.push(`DOC::${url}`);
        }
        for (let i = 0; i < photos.length; i++) {
          saveBtn.textContent = `Uploading photo ${i + 1}/${photos.length}…`;
          const url = await MVOA.uploadPhotoToDrive(photos[i].file, `AMC_${asset.AssetCode}_${dateVal}_photo${i + 1}_${photos[i].name}`);
          urlParts.push(`PHOTO::${url}`);
        }
        const reportUrl = urlParts.join('|');
        const updated = Object.assign({}, asset, { LastDone: dateVal });
        await MVOA.sheetsUpdateRow(MVOA.TABS.hsAmcAssets, asset.rowNumber, AMC_COLS.map(c => updated[c] !== undefined ? updated[c] : ''));
        const existingLogRows = await MVOA.sheetsRead(MVOA.TABS.hsAmcLog);
        const existingLogIds = existingLogRows.slice(1).map(r => r[0]).filter(Boolean);
        const logId = MVOA.nextId('AMCLOG', existingLogIds);
        const user = MVOA.getUser();
        await MVOA.sheetsAppend(MVOA.TABS.hsAmcLog, [logId, asset.AssetID, dateVal, user.name, reportUrl]);
        modal.remove();
        renderAmcCompliance(container);
      } catch (e) {
        errEl.textContent = 'Could not save: ' + e.message;
        saveBtn.disabled = false;
        saveBtn.textContent = 'Save';
      }
    });
    renderAttachLists();
  }

  // Parses a ReportURL cell into individual (kind, url) entries. Handles
  // the new "DOC::url|PHOTO::url|..." multi-attachment format as well as
  // older single-attachment rows that have no "::" tag at all.
  function parseReportUrls(reportUrl) {
    if (!reportUrl) return [];
    return reportUrl.split('|').filter(Boolean).map(part => {
      const idx = part.indexOf('::');
      if (idx === -1) return { kind: 'REPORT', url: part };
      return { kind: part.slice(0, idx), url: part.slice(idx + 2) };
    });
  }

  // ───────────────────────────────────────────────────────────
  // IN / OUT LOG — Sewage/Garbage/Water Tanker/Garden Waste. Doesn't fit
  // the generic scan→checklist shape at all: multiple IN/OUT entries can
  // happen per day (a vehicle could come and go more than once), and
  // Sewage/Garbage additionally need a WEEKLY rollup evaluated only on
  // Sunday (≥2 visits for Sewage, ≥3 for Garbage, Mon-Sun) — genuinely
  // different from "one submission per day/shift" everything else here
  // assumes, so this is its own dedicated screen + sheet (HSInOutLog)
  // rather than forced through HSChecklistLog/Items. Referenced by its
  // raw tab name rather than through MVOA.TABS, since that lookup lives
  // in shared.js and adding an entry there wasn't available this
  // session — functionally identical either way.
  // ───────────────────────────────────────────────────────────
  const TAB_HS_INOUT_LOG = 'HSInOutLog';
  // VehicleDetails — appended at the end (position-safe against the sheet,
  // same convention as every other after-the-fact column in this app).
  // Blank on every normal photo-backed entry; filled in only when the
  // guard used the manual "Enter Vehicle Details" fallback because the
  // network dropped mid-save (see logInOutEntry / openManualVehicleEntry)
  // — its presence is also what tells the live list and Monthly Report
  // this was a deliberate manual log, not a missing/failed photo.
  // ADDED Sept 2026 — 'BackfilledAt': blank on every normal entry (live,
  // photo-backed OR the same-moment "no signal" manual fallback above —
  // both record Timestamp as the actual moment they were saved). Set
  // ONLY by the "Add Missed Entry" flow (see openBackfillEntry) to the
  // real moment that entry was actually typed in, which is genuinely
  // different from its Timestamp (a past date/time the guard/supervisor
  // picked after the fact, for a round that happened but was never
  // logged digitally at the time — a full connectivity miss, not just a
  // failed photo upload). This is what the live list/Monthly Report use
  // to mark a "✏️ Backfilled" entry distinctly from a "📝 manual
  // (no signal)" one, even though both can have VehicleDetails set.
  // ADDED Oct 2026 — 'EditedBy'/'EditedAt': blank on every entry that has
  // never been corrected; set by openInOutEditDialog when someone fixes a
  // wrong entry (see that function), so a corrected entry is visibly
  // marked in the live list rather than silently indistinguishable from
  // an original one. Appended at the very end, position-safe.
  const INOUT_LOG_COLS = ['LogID', 'Type', 'Direction', 'Timestamp', 'PhotoURL', 'LoggedBy', 'VehicleDetails', 'BackfilledAt', 'EditedBy', 'EditedAt'];
  // weeklyMin: null means "frequency not defined" per the spec — no
  // Fail concept at all for that type, logging only.
  // allowBackfill: ADDED Sept 2026, originally Sewage Disposal/Water
  // Tanker only (the two photo-required types, where a connectivity
  // drop can block logging entirely) — WIDENED Sept 2026 per explicit
  // instruction to all four types, so a missed Garbage/Garden Waste
  // entry (plain text append that still failed, or was simply never
  // attempted) can be backfilled too.
  const IN_OUT_TYPES = [
    { key: 'Sewage Disposal', needsPhoto: true, weeklyMin: 2, allowBackfill: true },
    { key: 'Garbage Disposal', needsPhoto: false, weeklyMin: 3, allowBackfill: true },
    { key: 'Water Tanker', needsPhoto: true, weeklyMin: null, allowBackfill: true },
    { key: 'Garden Waste Disposal', needsPhoto: false, weeklyMin: null, allowBackfill: true }
  ];
  // "Within 7 days of current date", per explicit instruction — inclusive
  // of today, so the earliest selectable date is 6 days before today.
  const BACKFILL_MAX_DAYS_AGO = 6;

  async function renderInOutLog(container) {
    container.innerHTML = `
      <div class="mvoa-row" style="margin-bottom:10px;">
        <button id="hs-back-scan" class="btn-secondary">← Back</button>
        <strong>🚚 In / Out Log — ${escapeHtml(categoryLabel(currentScan.qrTarget))}</strong>
      </div>
      <div id="hs-inout-body"><p class="muted">Loading…</p></div>
    `;
    container.querySelector('#hs-back-scan').addEventListener('click', () => renderScanResult(container));

    const bodyEl = container.querySelector('#hs-inout-body');
    let logs;
    try {
      const rows = await MVOA.sheetsRead(TAB_HS_INOUT_LOG);
      logs = rowsToObjs(rows, INOUT_LOG_COLS);
    } catch (e) {
      bodyEl.innerHTML = `<p class="error-text">Could not load: ${e.message}</p>`;
      return;
    }

    const today = new Date(); today.setHours(0, 0, 0, 0);
    const monday = mondayOfWeek(today);

    // Weekly evaluation — see evaluateWeeklyInOutCompliance. Deliberately
    // client-triggered (no reliable background trigger exists in this
    // app yet) rather than skipped: whoever opens this screen causes the
    // check to run, with its own dedup so opening it repeatedly never
    // creates duplicate tasks. Creating a NEW shortfall ticket only
    // happens on Sunday, once the full week's count is actually known —
    // but auto-CLOSING an already-open ticket (because visits since
    // caught up to the weekly minimum) can and should happen any day,
    // not just once a week, so that's run every time regardless.
    await evaluateWeeklyInOutCompliance(logs, monday, today, /* closeOnly */ today.getDay() !== 0);

    function countThisWeek(typeKey, direction) {
      return logs.filter(l => l.Type === typeKey && l.Direction === direction &&
        new Date(l.Timestamp) >= monday && new Date(l.Timestamp) <= new Date(today.getTime() + 86400000)).length;
    }
    function todaysEntries(typeKey) {
      return logs.filter(l => l.Type === typeKey && new Date(l.Timestamp).toDateString() === today.toDateString())
        .sort((a, b) => a.Timestamp.localeCompare(b.Timestamp));
    }

    bodyEl.innerHTML = IN_OUT_TYPES.map(t => {
      const weekCount = countThisWeek(t.key, 'IN');
      const entries = todaysEntries(t.key);
      const isSunday = today.getDay() === 0;
      const weeklyStatusHtml = t.weeklyMin
        ? `<p class="muted" style="margin:0 0 8px;">This week: ${weekCount} visit(s)${isSunday
            ? (weekCount < t.weeklyMin ? ` <span style="color:#b3261e;font-weight:700;">— below the minimum of ${t.weeklyMin}</span>` : ` <span style="color:green;font-weight:700;">— meets the minimum</span>`)
            : ` (minimum ${t.weeklyMin} by Sunday)`}</p>`
        : '';
      // Which direction is actually loggable next — not just "today's"
      // entries, since a vehicle could log IN before midnight and OUT
      // after. Looks at the most recent entry of ANY day for this type;
      // no entries yet, or the last one was OUT, means IN is next; last
      // one was IN means OUT is next. This is what was missing before —
      // nothing stopped "Log IN" being pressed twice in a row with no
      // OUT in between, which is what looked like duplicate entries.
      const lastEntry = logs.filter(l => l.Type === t.key).sort((a, b) => a.Timestamp.localeCompare(b.Timestamp)).pop();
      const currentlyIn = lastEntry && lastEntry.Direction === 'IN';
      return `
        <div class="card" style="max-width:520px;margin:0 0 16px 0;">
          <h3 style="margin:0 0 8px;color:var(--mvoa-blue);">${escapeHtml(t.key)}</h3>
          ${weeklyStatusHtml}
          <div style="display:flex;gap:8px;margin-bottom:8px;">
            <button class="btn-primary hs-inout-btn" data-type="${escapeHtml(t.key)}" data-direction="IN" data-photo="${t.needsPhoto}" style="flex:1;" ${currentlyIn ? 'disabled' : ''}>Log IN</button>
            <button class="btn-secondary hs-inout-btn" data-type="${escapeHtml(t.key)}" data-direction="OUT" data-photo="${t.needsPhoto}" style="flex:1;" ${!currentlyIn ? 'disabled' : ''}>Log OUT</button>
          </div>
          ${currentlyIn ? `<p class="muted" style="margin:0 0 8px;font-size:0.8rem;">Currently IN — log OUT before logging IN again.</p>` : ''}
          ${t.allowBackfill ? `<button class="btn-secondary hs-backfill-btn" data-type="${escapeHtml(t.key)}" style="width:100%;margin-bottom:8px;">✏️ Add Missed Entry (past ${BACKFILL_MAX_DAYS_AGO + 1} days)</button>` : ''}
          <button class="btn-secondary hs-inout-recent-btn" data-type="${escapeHtml(t.key)}" style="width:100%;margin-bottom:8px;">🕘 Recent entries — edit / delete (past ${BACKFILL_MAX_DAYS_AGO + 1} days)</button>
          <p class="muted" style="margin:0 0 4px;font-size:0.8rem;font-weight:600;">Today:</p>
          ${entries.length ? entries.map(e => inOutEntryRowHtml(e)).join('') : '<p class="muted" style="font-size:0.85rem;">No entries today yet.</p>'}
        </div>
      `;
    }).join('');

    bodyEl.querySelectorAll('.hs-inout-btn').forEach(btn => {
      btn.addEventListener('click', () => {
        // Disable every log button the instant one is tapped — the
        // isLoggingInOut flag already blocks a re-entrant save, but
        // there was no visual feedback before the screen re-rendered,
        // so an impatient double-tap (or a slow network) could look
        // like nothing happened and invite a second real tap.
        bodyEl.querySelectorAll('.hs-inout-btn').forEach(b => b.disabled = true);
        logInOutEntry(btn.dataset.type, btn.dataset.direction, btn.dataset.photo === 'true', container);
      });
    });

    bodyEl.querySelectorAll('.hs-backfill-btn').forEach(btn => {
      btn.addEventListener('click', () => openBackfillEntry(btn.dataset.type, container));
    });
    bodyEl.querySelectorAll('.hs-inout-recent-btn').forEach(btn => {
      btn.addEventListener('click', () => openInOutRecentDialog(btn.dataset.type, container));
    });
    wireInOutEntryButtons(bodyEl, logs, container, null);
  }

  // ADDED Oct 2026 — per explicit request: "a provision also needed for
  // editing or deleting a wrong entry done in all categories." One entry
  // row, shared by the live "Today" list and the Recent-entries dialog so
  // both look and behave the same.
  function inOutEntryRowHtml(e) {
    return `<p class="${e.BackfilledAt ? '' : 'muted'}" style="margin:2px 0;font-size:0.85rem;${e.BackfilledAt ? 'color:#8a6d00;font-weight:600;' : ''}">${e.Direction} — ${formatDate(e.Timestamp)}${e.PhotoURL ? ` · <a href="${escapeHtml(e.PhotoURL)}" target="_blank" rel="noopener">📷</a>` : ''}${e.BackfilledAt ? ` · ✏️ ${escapeHtml(e.VehicleDetails || '')} (backfilled — added ${formatDate(e.BackfilledAt)})` : e.VehicleDetails ? ` · 🚚 ${escapeHtml(e.VehicleDetails)} (manual entry — no signal)` : ''}${e.EditedAt ? ` · <span style="color:#185fa5;">✎ corrected by ${escapeHtml(e.EditedBy || '')}</span>` : ''}
      <button class="btn-secondary hs-inout-edit-btn" data-log-id="${escapeHtml(e.LogID)}" style="font-size:0.72rem;padding:2px 7px;margin:0 0 0 6px;">✏️</button>
      <button class="btn-secondary hs-inout-delete-btn" data-log-id="${escapeHtml(e.LogID)}" style="font-size:0.72rem;padding:2px 7px;margin:0 0 0 2px;color:#b3261e;border-color:#b3261e;">🗑️</button></p>`;
  }
  function wireInOutEntryButtons(scopeEl, logs, container, onDone) {
    scopeEl.querySelectorAll('.hs-inout-edit-btn').forEach(btn => {
      btn.addEventListener('click', () => {
        const log = logs.find(l => l.LogID === btn.dataset.logId);
        if (log) openInOutEditDialog(log, container, onDone);
      });
    });
    scopeEl.querySelectorAll('.hs-inout-delete-btn').forEach(btn => {
      btn.addEventListener('click', () => {
        const log = logs.find(l => l.LogID === btn.dataset.logId);
        if (log) deleteInOutEntry(log, container, onDone);
      });
    });
  }

  // Everything logged for one type in the last BACKFILL_MAX_DAYS_AGO+1
  // days, newest first — the live card only ever shows TODAY, so a wrong
  // entry from yesterday (or a backfilled one) would otherwise have no way
  // to be reached for correction.
  async function openInOutRecentDialog(typeKey, container) {
    const modal = document.createElement('div');
    modal.className = 'ops-qr-modal';
    modal.innerHTML = `
      <div class="ops-qr-box" style="text-align:left;max-height:85vh;overflow-y:auto;">
        <h3 style="margin-top:0;">Recent entries — ${escapeHtml(typeKey)}</h3>
        <div id="hs-inout-recent-body"><p class="muted">Loading…</p></div>
        <button id="hs-inout-recent-close" class="btn-secondary" style="margin-top:10px;">Close</button>
      </div>`;
    document.body.appendChild(modal);
    modal.querySelector('#hs-inout-recent-close').addEventListener('click', () => modal.remove());
    const bodyEl = modal.querySelector('#hs-inout-recent-body');
    async function loadAndRender() {
      try {
        const rows = await MVOA.sheetsRead(TAB_HS_INOUT_LOG);
        const from = new Date(); from.setHours(0, 0, 0, 0); from.setDate(from.getDate() - BACKFILL_MAX_DAYS_AGO);
        const entries = rowsToObjs(rows, INOUT_LOG_COLS)
          .filter(l => l.Type === typeKey && l.Timestamp && new Date(l.Timestamp) >= from)
          .sort((a, b) => b.Timestamp.localeCompare(a.Timestamp));
        bodyEl.innerHTML = entries.length ? entries.map(inOutEntryRowHtml).join('') : '<p class="muted">No entries in the last 7 days.</p>';
        wireInOutEntryButtons(bodyEl, entries, container, loadAndRender);
      } catch (e) {
        bodyEl.innerHTML = `<p class="error-text">Could not load: ${escapeHtml(e.message)}</p>`;
      }
    }
    await loadAndRender();
  }

  // How many back-to-back same-direction pairs (IN,IN or OUT,OUT) a
  // type's timeline has — used to warn if an edit would make the IN/OUT
  // alternation worse than it already was.
  function inOutAdjacentDupCount(entries) {
    const sorted = entries.slice().sort((a, b) => a.Timestamp.localeCompare(b.Timestamp));
    let n = 0;
    for (let i = 1; i < sorted.length; i++) if (sorted[i].Direction === sorted[i - 1].Direction) n++;
    return n;
  }

  // Edit one existing entry — direction, date, time, vehicle details, and
  // (for the photo-required types) replace the photo. Writes the SAME row
  // in place so weekly compliance, dashboards and the Monthly Report all
  // pick the correction up automatically. Looks the row up fresh by LogID
  // at save time rather than trusting the rowNumber from when the list was
  // drawn — a delete elsewhere in the meantime shifts every row below it.
  function openInOutEditDialog(log, container, onDone) {
    const typeDef = IN_OUT_TYPES.find(t => t.key === log.Type) || {};
    const ts = new Date(log.Timestamp);
    const today = new Date(); today.setHours(0, 0, 0, 0);
    const minDateStr = isoDate(new Date(today.getTime() - BACKFILL_MAX_DAYS_AGO * 86400000));
    const maxDateStr = isoDate(today);
    const timeStr = String(ts.getHours()).padStart(2, '0') + ':' + String(ts.getMinutes()).padStart(2, '0');
    let newPhoto = null;
    const modal = document.createElement('div');
    modal.className = 'ops-qr-modal';
    modal.innerHTML = `
      <div class="ops-qr-box" style="text-align:left;">
        <h3 style="margin-top:0;">Correct Entry — ${escapeHtml(log.Type)}</h3>
        <label style="display:block;margin-bottom:8px;">Direction
          <select id="hs-ioedit-dir" style="width:100%;padding:8px;margin-top:4px;box-sizing:border-box;">
            <option value="IN" ${log.Direction === 'IN' ? 'selected' : ''}>IN</option>
            <option value="OUT" ${log.Direction === 'OUT' ? 'selected' : ''}>OUT</option>
          </select>
        </label>
        <div class="mvoa-row" style="gap:10px;">
          <label style="flex:1;">Date
            <input type="date" id="hs-ioedit-date" min="${minDateStr}" max="${maxDateStr}" value="${isoDate(ts)}" style="width:100%;padding:8px;margin-top:4px;box-sizing:border-box;">
          </label>
          <label style="flex:1;">Time
            <input type="time" id="hs-ioedit-time" value="${timeStr}" style="width:100%;padding:8px;margin-top:4px;box-sizing:border-box;">
          </label>
        </div>
        <label style="display:block;margin-top:8px;">Vehicle Details
          <input type="text" id="hs-ioedit-vehicle" value="${escapeHtml(log.VehicleDetails || '')}" style="width:100%;padding:8px;margin-top:4px;box-sizing:border-box;">
        </label>
        ${typeDef.needsPhoto ? `
        <p class="muted" style="margin:8px 0 2px;font-size:0.85rem;">${log.PhotoURL ? `Current photo: <a href="${escapeHtml(log.PhotoURL)}" target="_blank" rel="noopener">📷 view</a>` : 'No photo on this entry.'} <span id="hs-ioedit-photo-note"></span></p>
        <button id="hs-ioedit-photo-btn" class="btn-secondary" style="width:100%;">📷 ${log.PhotoURL ? 'Replace' : 'Add'} photo</button>` : ''}
        <p class="error-text" id="hs-ioedit-err" style="min-height:1.2em;margin:8px 0 0;"></p>
        <div class="mvoa-row" style="margin-top:10px;">
          <button id="hs-ioedit-save" class="btn-primary">Save Correction</button>
          <button id="hs-ioedit-cancel" class="btn-secondary">Cancel</button>
        </div>
      </div>`;
    document.body.appendChild(modal);
    const errEl = modal.querySelector('#hs-ioedit-err');
    modal.querySelector('#hs-ioedit-cancel').addEventListener('click', () => modal.remove());
    const photoBtn = modal.querySelector('#hs-ioedit-photo-btn');
    if (photoBtn) photoBtn.addEventListener('click', async () => {
      const a = await MVOA.pickAttachment({ photoOnly: true, useCamera: false });
      if (a) { newPhoto = a; modal.querySelector('#hs-ioedit-photo-note').textContent = `→ will be replaced with ${a.name}`; }
    });
    let isSaving = false;
    modal.querySelector('#hs-ioedit-save').addEventListener('click', async () => {
      if (isSaving) return;
      errEl.textContent = '';
      const direction = modal.querySelector('#hs-ioedit-dir').value;
      const dateStr = modal.querySelector('#hs-ioedit-date').value;
      const time = modal.querySelector('#hs-ioedit-time').value;
      const vehicle = modal.querySelector('#hs-ioedit-vehicle').value.trim();
      if (!dateStr || dateStr < minDateStr || dateStr > maxDateStr) { errEl.textContent = `Pick a date within the last ${BACKFILL_MAX_DAYS_AGO + 1} days.`; return; }
      if (!time) { errEl.textContent = 'Enter the time.'; return; }
      const [y, mo, d] = dateStr.split('-').map(Number);
      const [h, mi] = time.split(':').map(Number);
      const newTs = new Date(y, mo - 1, d, h, mi, 0, 0);
      if (newTs > new Date()) { errEl.textContent = 'The time cannot be in the future.'; return; }
      isSaving = true;
      errEl.textContent = 'Saving…';
      try {
        const rows = await MVOA.sheetsRead(TAB_HS_INOUT_LOG);
        const all = rowsToObjs(rows, INOUT_LOG_COLS);
        const fresh = all.find(l => l.LogID === log.LogID);
        if (!fresh) throw new Error('This entry no longer exists — it may have been deleted.');
        const sameType = all.filter(l => l.Type === fresh.Type);
        const after = sameType.map(l => l.LogID === fresh.LogID ? Object.assign({}, l, { Direction: direction, Timestamp: newTs.toISOString() }) : l);
        if (inOutAdjacentDupCount(after) > inOutAdjacentDupCount(sameType) &&
            !confirm(`This change would leave two ${direction === fresh.Direction ? direction : 'IN/OUT'} entries back-to-back for ${fresh.Type} (an IN without an OUT, or the reverse). Save anyway?`)) {
          isSaving = false; errEl.textContent = ''; return;
        }
        let photoUrl = fresh.PhotoURL;
        if (newPhoto) {
          errEl.textContent = 'Uploading photo…';
          photoUrl = await MVOA.uploadPhotoToDrive(newPhoto.file, `${fresh.LogID}_corrected_${newPhoto.name}`);
        }
        const user = MVOA.getUser();
        const updated = Object.assign({}, fresh, {
          Direction: direction, Timestamp: newTs.toISOString(), VehicleDetails: vehicle, PhotoURL: photoUrl,
          EditedBy: user.name, EditedAt: new Date().toISOString()
        });
        await MVOA.sheetsUpdateRow(TAB_HS_INOUT_LOG, fresh.rowNumber, INOUT_LOG_COLS.map(c => updated[c] !== undefined ? updated[c] : ''));
        try {
          await MVOA.logAudit({ module: 'InOutLog', requestId: fresh.LogID, eventType: 'Entry corrected',
            comment: `${fresh.Type}: ${fresh.Direction} ${fresh.Timestamp} → ${direction} ${newTs.toISOString()}` });
        } catch (e) { /* best-effort */ }
        modal.remove();
        await renderInOutLog(container);
        if (onDone) await onDone();
      } catch (e) {
        errEl.textContent = 'Could not save: ' + e.message;
        isSaving = false;
      }
    });
  }

  async function deleteInOutEntry(log, container, onDone) {
    if (!confirm(`Delete this ${log.Type} ${log.Direction} entry (${formatDate(log.Timestamp)})? This cannot be undone.`)) return;
    try {
      const rows = await MVOA.sheetsRead(TAB_HS_INOUT_LOG);
      const fresh = rowsToObjs(rows, INOUT_LOG_COLS).find(l => l.LogID === log.LogID);
      if (!fresh) throw new Error('This entry no longer exists — it may already have been deleted.');
      await MVOA.sheetsDeleteRows(TAB_HS_INOUT_LOG, [fresh.rowNumber]);
      try {
        await MVOA.logAudit({ module: 'InOutLog', requestId: fresh.LogID, eventType: 'Entry deleted',
          comment: `${fresh.Type}: ${fresh.Direction} ${fresh.Timestamp} (logged by ${fresh.LoggedBy})` });
      } catch (e) { /* best-effort */ }
      await renderInOutLog(container);
      if (onDone) await onDone();
    } catch (e) {
      alert('Could not delete: ' + e.message);
    }
  }

  let isLoggingInOut = false;
  async function logInOutEntry(typeKey, direction, needsPhoto, container) {
    if (isLoggingInOut) return;
    let photoFile = null, photoName = '';
    if (needsPhoto) {
      // Forces the actual camera — the timestamped photo IS the record
      // that the vehicle was there, same reasoning as Security's Rounds.
      const a = await MVOA.pickAttachment({ photoOnly: true, useCamera: true });
      if (!a) {
        // Cancelled — the calling click handler disabled every log
        // button before this ran, so re-enable them here since we're
        // returning without the re-render that would normally do it.
        container.querySelectorAll('.hs-inout-btn').forEach(b => b.disabled = false);
        return;
      }
      photoFile = a.file; photoName = a.name;
    }
    isLoggingInOut = true;
    try {
      const existingRows = await MVOA.sheetsRead(TAB_HS_INOUT_LOG);
      const existingIds = existingRows.slice(1).map(r => r[0]).filter(Boolean);
      // Authoritative re-check, not just trusting the disabled button —
      // guards against a stale screen or two people logging the same
      // gate at once. Re-reads the actual last entry right before
      // writing, same reasoning as hasSubmittedToday's submit-time check.
      const allLogs = rowsToObjs(existingRows, INOUT_LOG_COLS);
      const lastEntry = allLogs.filter(l => l.Type === typeKey).sort((a, b) => a.Timestamp.localeCompare(b.Timestamp)).pop();
      const currentlyIn = lastEntry && lastEntry.Direction === 'IN';
      if (direction === 'IN' && currentlyIn) {
        alert(`Already logged IN for ${typeKey} — log OUT first.`);
        isLoggingInOut = false;
        await renderInOutLog(container);
        return;
      }
      if (direction === 'OUT' && !currentlyIn) {
        alert(`${typeKey} isn't currently logged IN.`);
        isLoggingInOut = false;
        await renderInOutLog(container);
        return;
      }
      const logId = MVOA.nextId('IOLOG', existingIds);
      let photoUrl = '';
      if (photoFile) photoUrl = await MVOA.uploadPhotoToDrive(photoFile, `${logId}_${photoName}`);
      const user = MVOA.getUser();
      const row = INOUT_LOG_COLS.map(c => ({
        LogID: logId, Type: typeKey, Direction: direction, Timestamp: new Date().toISOString(),
        PhotoURL: photoUrl, LoggedBy: user.name, VehicleDetails: ''
      })[c]);
      await MVOA.sheetsAppend(TAB_HS_INOUT_LOG, row);
      await renderInOutLog(container); // fresh render creates its own enabled buttons
    } catch (e) {
      // One attempt only — on a genuinely weak connection (the known
      // issue at the main gate) the photo upload is usually the actual
      // failure point, so rather than retry the same heavy request, fall
      // straight back to a manual entry that skips the photo entirely
      // and just records who/what/when as typed by the guard. The record
      // still gets its timestamp — see openManualVehicleEntry.
      openManualVehicleEntry(typeKey, direction, container);
    }
    isLoggingInOut = false;
  }

  // Fallback when the normal (photo-backed) save fails — see the catch
  // above. Deliberately skips the photo step entirely rather than retrying
  // it, since a photo upload is a much bigger request than a plain text
  // append and is usually what actually failed on a marginal connection.
  // Still writes to the same HSInOutLog sheet, with the same IN/OUT
  // same-state guard as the normal path, and still gets a real timestamp
  // at the moment it's saved — this is a manual record, not a backdated
  // guess. VehicleDetails being non-blank is what marks it as a manual
  // entry to the live list and Monthly Report (see those render spots).
  function openManualVehicleEntry(typeKey, direction, container) {
    const modal = document.createElement('div');
    modal.className = 'ops-qr-modal';
    modal.innerHTML = `
      <div class="ops-qr-box">
        <h3 style="margin-top:0;">Enter Vehicle Details</h3>
        <p class="muted" style="font-size:0.85rem;margin:0 0 10px;">
          Could not save automatically — likely a weak connection at the gate. Enter the vehicle details below to log <strong>${escapeHtml(typeKey)} — ${escapeHtml(direction)}</strong> manually; the time is recorded automatically the moment you save.
        </p>
        <label>Vehicle Details
          <input type="text" id="hs-manual-vehicle" placeholder="e.g. vehicle number / description" style="width:100%;padding:8px;margin-top:4px;box-sizing:border-box;">
        </label>
        <p class="error-text" id="hs-manual-err" style="min-height:1.2em;margin:8px 0 0;"></p>
        <div class="mvoa-row" style="margin-top:10px;">
          <button id="hs-manual-submit" class="btn-primary">Save Entry</button>
          <button id="hs-manual-cancel" class="btn-secondary">Cancel</button>
        </div>
      </div>
    `;
    document.body.appendChild(modal);
    const input = modal.querySelector('#hs-manual-vehicle');
    const errEl = modal.querySelector('#hs-manual-err');
    input.focus();

    function reEnableButtons() {
      container.querySelectorAll('.hs-inout-btn').forEach(b => b.disabled = false);
    }
    modal.querySelector('#hs-manual-cancel').addEventListener('click', () => {
      modal.remove();
      reEnableButtons();
    });

    let isSaving = false;
    modal.querySelector('#hs-manual-submit').addEventListener('click', async () => {
      if (isSaving) return;
      const details = input.value.trim();
      if (!details) { errEl.textContent = 'Enter the vehicle details before saving.'; return; }
      isSaving = true;
      errEl.textContent = 'Saving…';
      try {
        // Same authoritative re-check as the normal path — a stale screen
        // or a second guard logging the same gate shouldn't produce two
        // IN entries in a row here either.
        const existingRows = await MVOA.sheetsRead(TAB_HS_INOUT_LOG);
        const existingIds = existingRows.slice(1).map(r => r[0]).filter(Boolean);
        const allLogs = rowsToObjs(existingRows, INOUT_LOG_COLS);
        const lastEntry = allLogs.filter(l => l.Type === typeKey).sort((a, b) => a.Timestamp.localeCompare(b.Timestamp)).pop();
        const currentlyIn = lastEntry && lastEntry.Direction === 'IN';
        if (direction === 'IN' && currentlyIn) { errEl.textContent = `Already logged IN for ${typeKey} — log OUT first.`; isSaving = false; return; }
        if (direction === 'OUT' && !currentlyIn) { errEl.textContent = `${typeKey} isn't currently logged IN.`; isSaving = false; return; }
        const logId = MVOA.nextId('IOLOG', existingIds);
        const user = MVOA.getUser();
        const row = INOUT_LOG_COLS.map(c => ({
          LogID: logId, Type: typeKey, Direction: direction, Timestamp: new Date().toISOString(),
          PhotoURL: '', LoggedBy: user.name, VehicleDetails: details
        })[c]);
        await MVOA.sheetsAppend(TAB_HS_INOUT_LOG, row);
        modal.remove();
        await renderInOutLog(container); // fresh render creates its own enabled buttons
      } catch (e) {
        errEl.textContent = 'Still could not save: ' + e.message + ' — try again once you have signal.';
        isSaving = false;
      }
    });
  }

  // ADDED Sept 2026 — "Add Missed Entry", per explicit instruction:
  // sometimes a connectivity issue at the gate means Sewage
  // Disposal/Water Tanker (the two photo-required types — see
  // IN_OUT_TYPES.allowBackfill) can't be logged AT ALL, not even via the
  // no-signal manual-vehicle-details fallback above (that one still
  // needs a live save to succeed; if the connection is down hard enough,
  // even that plain text append fails). This lets whoever has access to
  // this screen add the missed IN and/or OUT afterward, for a date
  // within the last BACKFILL_MAX_DAYS_AGO+1 days, with the actual
  // event time and vehicle details typed in — writes to the exact same
  // HSInOutLog sheet as a live entry, so weekly compliance counts,
  // dashboards and the Monthly Report all pick it up automatically with
  // no separate handling needed; the only thing that marks it apart is
  // BackfilledAt (see the INOUT_LOG_COLS comment), which the live list
  // and Monthly Report use to show it in a distinct color.
  function openBackfillEntry(typeKey, container) {
    const today = new Date(); today.setHours(0, 0, 0, 0);
    const minDate = new Date(today.getTime() - BACKFILL_MAX_DAYS_AGO * 86400000);
    const maxDateStr = isoDate(today);
    const minDateStr = isoDate(minDate);
    const modal = document.createElement('div');
    modal.className = 'ops-qr-modal';
    modal.innerHTML = `
      <div class="ops-qr-box">
        <h3 style="margin-top:0;">Add Missed Entry — ${escapeHtml(typeKey)}</h3>
        <p class="muted" style="font-size:0.85rem;margin:0 0 10px;">
          For a round that actually happened but couldn't be logged at the time (no signal). Fill in Log IN and/or Log OUT — leave one blank if only the other was missed. Only dates within the last ${BACKFILL_MAX_DAYS_AGO + 1} days can be used.
        </p>
        <label style="display:block;margin-bottom:8px;">Date
          <input type="date" id="hs-backfill-date" min="${minDateStr}" max="${maxDateStr}" value="${maxDateStr}" style="width:100%;padding:8px;margin-top:4px;box-sizing:border-box;">
        </label>
        <div class="mvoa-row" style="gap:10px;">
          <label style="flex:1;">Log IN time
            <input type="time" id="hs-backfill-in" style="width:100%;padding:8px;margin-top:4px;box-sizing:border-box;">
          </label>
          <label style="flex:1;">Log OUT time
            <input type="time" id="hs-backfill-out" style="width:100%;padding:8px;margin-top:4px;box-sizing:border-box;">
          </label>
        </div>
        <label style="display:block;margin-top:8px;">Vehicle Details
          <input type="text" id="hs-backfill-vehicle" placeholder="e.g. vehicle number / description" style="width:100%;padding:8px;margin-top:4px;box-sizing:border-box;">
        </label>
        <p class="error-text" id="hs-backfill-err" style="min-height:1.2em;margin:8px 0 0;"></p>
        <div class="mvoa-row" style="margin-top:10px;">
          <button id="hs-backfill-submit" class="btn-primary">Save Entry</button>
          <button id="hs-backfill-cancel" class="btn-secondary">Cancel</button>
        </div>
      </div>
    `;
    document.body.appendChild(modal);
    const dateInput = modal.querySelector('#hs-backfill-date');
    const inInput = modal.querySelector('#hs-backfill-in');
    const outInput = modal.querySelector('#hs-backfill-out');
    const vehicleInput = modal.querySelector('#hs-backfill-vehicle');
    const errEl = modal.querySelector('#hs-backfill-err');
    dateInput.focus();

    modal.querySelector('#hs-backfill-cancel').addEventListener('click', () => modal.remove());

    // Builds a real Date from the picked local date + a "HH:MM" time
    // string — NOT string concatenation into an ISO literal, since that
    // would be interpreted as UTC and shift by the device's timezone
    // offset. This mirrors how every live entry already gets its
    // Timestamp (new Date().toISOString() off a local Date), just with
    // picked components instead of "now".
    function localDateTime(dateStr, timeStr) {
      const [y, mo, d] = dateStr.split('-').map(Number);
      const [h, mi] = timeStr.split(':').map(Number);
      return new Date(y, mo - 1, d, h, mi, 0, 0);
    }

    let isSaving = false;
    modal.querySelector('#hs-backfill-submit').addEventListener('click', async () => {
      if (isSaving) return;
      errEl.textContent = '';
      const dateStr = dateInput.value;
      const inTime = inInput.value;
      const outTime = outInput.value;
      const vehicle = vehicleInput.value.trim();
      if (!dateStr || dateStr < minDateStr || dateStr > maxDateStr) {
        errEl.textContent = `Pick a date within the last ${BACKFILL_MAX_DAYS_AGO + 1} days.`;
        return;
      }
      if (!inTime && !outTime) {
        errEl.textContent = 'Enter a Log IN time, a Log OUT time, or both.';
        return;
      }
      if (!vehicle) {
        errEl.textContent = 'Enter the vehicle details before saving.';
        return;
      }
      const inDt = inTime ? localDateTime(dateStr, inTime) : null;
      const outDt = outTime ? localDateTime(dateStr, outTime) : null;
      if (inDt && outDt && outDt <= inDt) {
        errEl.textContent = 'Log OUT time must be after Log IN time.';
        return;
      }
      isSaving = true;
      errEl.textContent = 'Saving…';
      try {
        const existingRows = await MVOA.sheetsRead(TAB_HS_INOUT_LOG);
        const existingIds = existingRows.slice(1).map(r => r[0]).filter(Boolean);
        const allLogs = rowsToObjs(existingRows, INOUT_LOG_COLS);
        // Soft duplicate check only — a legitimate second visit the same
        // day is possible, so this warns rather than blocks.
        const dupe = allLogs.some(l => l.Type === typeKey &&
          ((inDt && l.Direction === 'IN' && isoDate(new Date(l.Timestamp)) === dateStr) ||
           (outDt && l.Direction === 'OUT' && isoDate(new Date(l.Timestamp)) === dateStr)));
        if (dupe && !confirm(`${typeKey} already has an entry on ${dateStr}. Add this one anyway?`)) {
          isSaving = false;
          errEl.textContent = '';
          return;
        }
        const user = MVOA.getUser();
        const backfilledAt = new Date().toISOString();
        const rowsToAppend = [];
        if (inDt) {
          const logId = MVOA.nextId('IOLOG', existingIds);
          existingIds.push(logId);
          rowsToAppend.push(INOUT_LOG_COLS.map(c => ({
            LogID: logId, Type: typeKey, Direction: 'IN', Timestamp: inDt.toISOString(),
            PhotoURL: '', LoggedBy: user.name, VehicleDetails: vehicle, BackfilledAt: backfilledAt
          })[c]));
        }
        if (outDt) {
          const logId = MVOA.nextId('IOLOG', existingIds);
          existingIds.push(logId);
          rowsToAppend.push(INOUT_LOG_COLS.map(c => ({
            LogID: logId, Type: typeKey, Direction: 'OUT', Timestamp: outDt.toISOString(),
            PhotoURL: '', LoggedBy: user.name, VehicleDetails: vehicle, BackfilledAt: backfilledAt
          })[c]));
        }
        for (const row of rowsToAppend) {
          await MVOA.sheetsAppend(TAB_HS_INOUT_LOG, row);
        }
        modal.remove();
        await renderInOutLog(container);
      } catch (e) {
        errEl.textContent = 'Could not save: ' + e.message + ' — try again once you have signal.';
        isSaving = false;
      }
    });
  }

  // ───────────────────────────────────────────────────────────
  // Concurrency guard for the auto-task-creation checks below — bug
  // found in testing: each of these does an unguarded sheetsRead
  // (OpsTasks) → check title → sheetsAppend-if-missing, with real
  // network latency in between. Two overlapping calls for the SAME
  // check (e.g. Home's evaluateAllMissedRounds() firing in the
  // background right as the user taps into a category, which
  // independently calls evaluateMissedRounds() for that same category —
  // exactly what produced two identical "Round 1 not performed" tasks)
  // can both read "not created yet" before either has appended, and
  // both append — an exact duplicate ticket. This tracks which checks
  // are currently in flight by a string key; an overlapping call for
  // the same key is a silent no-op instead of a second read-check-append
  // race. Per-session only (doesn't protect against two different
  // devices/tabs racing at the exact same instant), but that covers the
  // actual scenario this app can trigger on its own.
  // ───────────────────────────────────────────────────────────
  const inFlightAutoChecks = new Set();
  async function runOnceAtATime(key, fn) {
    if (inFlightAutoChecks.has(key)) return;
    inFlightAutoChecks.add(key);
    try { await fn(); } finally { inFlightAutoChecks.delete(key); }
  }

  // Runs only when opened on a Sunday — evaluates Mon-Sun visit counts
  // for whichever IN_OUT_TYPES entries define a weeklyMin (Sewage,
  // Garbage; Water Tanker/Garden Waste have none per the spec, so never
  // evaluated here), and creates ONE task per shortfall per week.
  // Dedup is by exact task title (embeds the week's Monday date) rather
  // than "any open task", since a closed task from an earlier week
  // shouldn't prevent detecting a NEW shortfall this week, but this
  // exact week's task should never be created twice regardless of
  // whether it's since been closed.
  async function evaluateWeeklyInOutCompliance(logs, monday, today, closeOnly) {
    await runOnceAtATime('weeklyInOut', () => evaluateWeeklyInOutComplianceImpl(logs, monday, today, closeOnly));
  }
  // closeOnly=true skips the create branch entirely (used on non-Sunday
  // calls — a mid-week shortfall isn't a real violation yet, the week
  // isn't over) but still runs the close branch every time, so a ticket
  // raised last Sunday can auto-resolve the moment enough visits catch
  // up, not just the following Sunday.
  async function evaluateWeeklyInOutComplianceImpl(logs, monday, today, closeOnly) {
    const closeRules = [];
    for (const t of IN_OUT_TYPES) {
      if (!t.weeklyMin) continue;
      const count = logs.filter(l => l.Type === t.key && l.Direction === 'IN' &&
        new Date(l.Timestamp) >= monday && new Date(l.Timestamp) <= new Date(today.getTime() + 86400000)).length;
      // Middle of the title (the count) can legitimately differ from
      // whatever it was when a ticket was first raised — matching on a
      // prefix+suffix pair (rather than the exact original title) is
      // what lets this find and close that older ticket even though the
      // count it originally complained about has since changed.
      const prefix = `Plant Rounds: ${t.key} — only `;
      const suffix = ` visit(s) this week (week of ${isoDate(monday)})`;
      if (count >= t.weeklyMin) {
        closeRules.push({
          matches: title => title.indexOf(prefix) === 0 && title.endsWith(suffix),
          note: `${t.key} now has ${count} visit(s) this week (needed ${t.weeklyMin}).`
        });
        continue;
      }
      if (closeOnly) continue;
      const title = `${prefix}${count}${suffix}`;
      try {
        const opsTaskRows = await MVOA.sheetsRead(MVOA.TABS.opsTasks);
        const alreadyExists = opsTaskRows.slice(1).some(r => (r[OPS_TASK_COL_IDX.Title] || '') === title);
        if (alreadyExists) continue;
        await createOpsTaskSerial({
          categoryName: 'Security',
          title,
          description: `Weekly minimum for ${t.key} is ${t.weeklyMin} visits (Monday–Sunday) — only ${count} recorded this week.`,
          assigneeTitle: 'Facility Manager',
          priority: 'Urgent',
          createdBy: 'System (Plant Rounds — weekly In/Out check)'
        });
      } catch (e) {
        // Best-effort — this runs passively on page load; don't block
        // the screen over it, worst case the check just runs again
        // next time someone opens this screen today.
      }
    }
    if (closeRules.length) {
      try { await MVOA.autoCloseOpsTasks(closeRules); } catch (e) { /* best-effort — retries next sweep */ }
    }
  }

  // WEEKLY-ONLY ITEMS (DayApplicability === 'WeeklyOnce') — e.g. Cob Web
  // Removal, DG/EB/Server/WTP Room Cleaning. No fixed day; just needs to
  // happen once Monday–Sunday. Evaluated only on Sunday, same shape as
  // evaluateWeeklyInOutCompliance: for every WeeklyOnce item on every
  // template belonging to this category, check whether any log for that
  // template this week recorded a Pass for it; if not, create one Ops
  // task. Dedup by exact title (embeds the week's Monday date) so
  // opening the screen repeatedly on Sunday never double-creates, but a
  // closed task from an earlier week never blocks detecting a new
  // shortfall this week.
  async function evaluateWeeklyItemCompliance(qrTarget) {
    await runOnceAtATime('weeklyItem:' + qrTarget, () => evaluateWeeklyItemComplianceImpl(qrTarget));
  }
  async function evaluateWeeklyItemComplianceImpl(qrTarget) {
    const now = new Date();
    const isSunday = now.getDay() === 0;
    const monday = mondayOfWeek(now);
    const relevantTemplates = templatesCache.filter(t => t.QRTarget === qrTarget);
    const closeRules = [];
    for (const template of relevantTemplates) {
      const weeklyItems = itemsCache.filter(i => i.TemplateID === template.TemplateID && i.DayApplicability === 'WeeklyOnce');
      if (!weeklyItems.length) continue;
      let logIdsThisWeek, results;
      try {
        const logRows = await MVOA.sheetsRead(MVOA.TABS.hsLog);
        logIdsThisWeek = new Set(
          rowsToObjs(logRows, LOG_COLS)
            .filter(l => l.TemplateID === template.TemplateID &&
              new Date(l.Timestamp) >= monday && new Date(l.Timestamp) <= new Date(now.getTime() + 86400000))
            .map(l => l.LogID)
        );
        const resultRows = await MVOA.sheetsRead(MVOA.TABS.hsItemResults);
        results = rowsToObjs(resultRows, RESULT_COLS);
      } catch (e) {
        continue; // best-effort — skip this template this pass, retries next time this screen opens
      }
      for (const item of weeklyItems) {
        const donePass = results.some(r => r.ItemID === item.ItemID && logIdsThisWeek.has(r.LogID) && r.Result === 'Pass');
        const title = `Plant Rounds: ${item.CheckItem} not done this week — ${categoryLabel(qrTarget)} (week of ${isoDate(monday)})`;
        if (donePass) {
          // A closed task from a PAST week never matches here (its own
          // week-of date is baked into the title), so this only ever
          // touches this week's ticket, exactly the one this Pass
          // actually resolves.
          closeRules.push({ matches: t => t === title, note: `${item.CheckItem} now has a Pass recorded this week.` });
          continue;
        }
        if (!isSunday) continue; // creating a NEW shortfall ticket waits for the full week to be known — closing an existing one doesn't
        try {
          const opsTaskRows = await MVOA.sheetsRead(MVOA.TABS.opsTasks);
          const alreadyExists = opsTaskRows.slice(1).some(r => (r[OPS_TASK_COL_IDX.Title] || '') === title);
          if (alreadyExists) continue;
          await createOpsTaskSerial({
            categoryName: effectiveFailTaskCategory(template, qrTarget),
            title,
            description: `${item.CheckItem} (${template.Name}) has no Pass recorded Monday–Sunday this week.`,
            assigneeTitle: 'Facility Manager',
            priority: 'Medium',
            createdBy: 'System (Plant Rounds — weekly item check)'
          });
        } catch (e) {
          // best-effort — same reasoning as above
        }
      }
    }
    if (closeRules.length) {
      try { await MVOA.autoCloseOpsTasks(closeRules); } catch (e) { /* best-effort — retries next sweep */ }
    }
  }

  // MISSED ROUNDS — a round whose window has fully closed with zero log
  // at all (not a photo missing from an existing submission — no
  // submission whatsoever) previously had no consequence: it just
  // showed as "—" in every report, indistinguishable from a day that
  // simply hasn't happened yet. Checked passively whenever Security is
  // opened, for today plus the last couple of days (not just today) —
  // catches a round that was truly skipped even if nobody opened the
  // app again until well after its window closed. Dedups by exact
  // title (date + round baked in) so re-opening the screen never
  // creates a second task for the same missed round.
  async function evaluateMissedRounds(qrTarget) {
    await runOnceAtATime('missedRounds:' + qrTarget, () => evaluateMissedRoundsImpl(qrTarget));
  }
  async function evaluateMissedRoundsImpl(qrTarget) {
    const template = templatesCache.find(t => t.QRTarget === qrTarget && (t.RoundBased === 'TRUE' || t.RoundBased === 'true'));
    if (!template) return;
    const rounds = activeRoundKeys();
    if (!rounds.length) return;
    const now = new Date();
    let logs;
    try {
      const logRows = await MVOA.sheetsRead(MVOA.TABS.hsLog);
      logs = rowsToObjs(logRows, LOG_COLS).filter(l => l.TemplateID === template.TemplateID);
    } catch (e) {
      return; // best-effort — passive check, just retries next time this screen opens
    }
    const DAYS_TO_CHECK = 3; // today + 2 days back
    for (let i = 0; i < DAYS_TO_CHECK; i++) {
      const day = new Date(now.getTime() - i * 86400000);
      for (const round of rounds) {
        const win = roundWindowsCache.find(r => r.RoundKey === round);
        if (!win) continue;
        const windowEnd = new Date(day.getFullYear(), day.getMonth(), day.getDate(), parseInt(win.EndHour, 10) || 0, parseInt(win.EndMinute, 10) || 0);
        if (windowEnd > now) continue; // window hasn't closed yet for that day — not missed, just not due
        const hasLog = logs.some(l => l.Shift === round && new Date(l.Timestamp).toDateString() === day.toDateString());
        if (hasLog) continue;
        const dateStr = isoDate(day);
        const title = `Plant Rounds: ${shiftLabel(round)} not performed — ${categoryLabel(qrTarget)} (${dateStr})`;
        try {
          const opsTaskRows = await MVOA.sheetsRead(MVOA.TABS.opsTasks);
          const alreadyExists = opsTaskRows.slice(1).some(r => (r[OPS_TASK_COL_IDX.Title] || '') === title);
          if (alreadyExists) continue;
          await createOpsTaskSerial({
            categoryName: effectiveFailTaskCategory(template, qrTarget),
            title,
            description: `${shiftLabel(round)} for ${template.Name} was never logged on ${dateStr}.`,
            assigneeTitle: 'Facility Manager',
            priority: 'High',
            createdBy: 'System (Plant Rounds — missed round check)'
          });
        } catch (e) {
          // best-effort
        }
      }
    }
  }

  function renderReportsMenu(container) {
    container.innerHTML = `
      <div class="mvoa-row" style="margin-bottom:10px;">
        <button id="hs-back-home" class="btn-secondary">← Back to Villa Complex Rounds</button>
        <strong>📈 Reports</strong>
      </div>
      <div class="card" style="max-width:420px;margin:0;">
        <button id="hs-report-failed" class="btn-secondary" style="width:100%;margin-bottom:8px;">❌ Failed Items Log</button>
        <button id="hs-report-tasks" class="btn-secondary" style="width:100%;margin-bottom:8px;">🔗 Auto-Flagged Task Resolution</button>
        <button id="hs-report-autoclose" class="btn-secondary" style="width:100%;margin-bottom:8px;">✅ Auto-Close Activity</button>
        <button id="hs-report-shift" class="btn-secondary" style="width:100%;margin-bottom:8px;">🕐 Shift Coverage (Daily)</button>
        <button id="hs-report-dg-weekly" class="btn-secondary" style="width:100%;margin-bottom:8px;">🔧 DG Operations (Weekly)</button>
        <button id="hs-report-dg-monthly" class="btn-secondary" style="width:100%;margin-bottom:8px;">🔧 DG Set Operations (Monthly)</button>
        <button id="hs-report-monthly" class="btn-secondary" style="width:100%;margin-bottom:8px;">📅 Monthly Report</button>
        <button id="hs-report-rounds-monthly" class="btn-secondary" style="width:100%;margin-bottom:8px;">🗓️ Rounds Monthly Report (Security)</button>
        <button id="hs-report-inout-monthly" class="btn-secondary" style="width:100%;margin-bottom:8px;">🚚 In/Out Monthly Report</button>
        <button id="hs-report-schedule" class="btn-secondary" style="width:100%;margin-bottom:8px;">🗂️ Inspection Schedule</button>
        <button id="hs-report-hk-schedule" class="btn-secondary" style="width:100%;">🧹 Housekeeping Schedule</button>
      </div>
    `;
    container.querySelector('#hs-back-home').addEventListener('click', () => renderHome(container));
    container.querySelector('#hs-report-failed').addEventListener('click', () => renderFailedItemsReport(container));
    container.querySelector('#hs-report-tasks').addEventListener('click', () => renderTaskResolutionReport(container));
    container.querySelector('#hs-report-autoclose').addEventListener('click', () => renderAutoCloseActivityReport(container));
    container.querySelector('#hs-report-shift').addEventListener('click', () => renderShiftCoverageReport(container));
    container.querySelector('#hs-report-dg-weekly').addEventListener('click', () => renderDgOperationsReport(container, 'weekly'));
    container.querySelector('#hs-report-dg-monthly').addEventListener('click', () => renderDgOperationsReport(container, 'monthly'));
    container.querySelector('#hs-report-hk-schedule').addEventListener('click', () => renderHousekeepingSchedule(container));
    container.querySelector('#hs-report-monthly').addEventListener('click', () => renderMonthlyReport(container));
    container.querySelector('#hs-report-rounds-monthly').addEventListener('click', () => renderRoundsMonthlyReport(container));
    container.querySelector('#hs-report-inout-monthly').addEventListener('click', () => renderInOutMonthlyReport(container));
    container.querySelector('#hs-report-schedule').addEventListener('click', () => renderInspectionSchedule(container));
  }

  // ───────────────────────────────────────────────────────────
  // ROUNDS MONTHLY REPORT — Security's Daily Rounds Photos as a full
  // month at a glance: one row per day, one column-group per active
  // round (from HSRoundWindows), one sub-column per item (Main Gate /
  // Location 2 / Location 3), each cell a clickable photo link (or ✕
  // if that round was logged but this item's photo is missing, or —
  // if the round wasn't logged that day at all). Picking a month
  // always shows just that month — nothing to reset explicitly, a
  // month picker naturally does this, same as the other monthly
  // reports.
  // ───────────────────────────────────────────────────────────
  let roundsMonthlyMonth = (() => { const n = new Date(); return `${n.getFullYear()}-${String(n.getMonth() + 1).padStart(2, '0')}`; })();

  function renderRoundsMonthlyReport(container) {
    container.innerHTML = `
      <div class="mvoa-row" style="margin-bottom:10px;">
        <button id="hs-back-reports" class="btn-secondary">← Reports</button>
        <strong>🗓️ Rounds Monthly Report — Security</strong>
      </div>
      <div class="mvoa-row" style="margin-bottom:12px;gap:8px;">
        <label class="muted">Month: <input id="hs-rounds-month" type="month" value="${roundsMonthlyMonth}"></label>
      </div>
      <div id="hs-rounds-monthly-body" style="max-height:72vh;overflow:auto;-webkit-overflow-scrolling:touch;"><p class="muted">Loading…</p></div>
    `;
    container.querySelector('#hs-back-reports').addEventListener('click', () => renderReportsMenu(container));
    container.querySelector('#hs-rounds-month').addEventListener('change', (e) => {
      roundsMonthlyMonth = e.target.value;
      loadRoundsMonthlyBody(container);
    });
    loadRoundsMonthlyBody(container);
  }

  async function loadRoundsMonthlyBody(container) {
    const bodyEl = container.querySelector('#hs-rounds-monthly-body');
    if (!bodyEl) return;
    const template = templatesCache.find(t => t.QRTarget === 'Security' && (t.RoundBased === 'TRUE' || t.RoundBased === 'true'));
    if (!template) { bodyEl.innerHTML = `<p class="muted">Daily Rounds Photos template not found.</p>`; return; }
    const items = itemsCache.filter(i => i.TemplateID === template.TemplateID).sort((a, b) => (parseInt(a.SeqNo, 10) || 0) - (parseInt(b.SeqNo, 10) || 0));
    const rounds = activeRoundKeys();
    let logs, results;
    try {
      const logRows = await MVOA.sheetsRead(MVOA.TABS.hsLog);
      // Bucket by the LOCAL calendar date the round was actually walked,
      // not a raw string-prefix match against the stored Timestamp (which
      // is UTC, via toISOString()). Round1 (2 AM–4 AM local) falls
      // entirely inside the window where local date and UTC date differ
      // (UTC is ~5.5h behind IST) — a 2:43 AM local scan on the 18th is
      // stored as "2026-08-17T21:13...Z", so a raw prefix match wrongly
      // bucketed EVERY Round1 entry, every day, onto the previous day's
      // row (and could drop a 1st-of-the-month Round1 entry from the
      // report entirely, since its UTC date belongs to the prior month).
      // new Date(...) + isoDate(...) converts back to local before
      // comparing, matching how hasSubmittedToday/shiftDayBucket already
      // do this correctly elsewhere. Round2/Round3 look unaffected only
      // because their local time-of-day happens to still share the same
      // UTC calendar date.
      logs = rowsToObjs(logRows, LOG_COLS).filter(l => l.TemplateID === template.TemplateID && l.Timestamp && isoDate(new Date(l.Timestamp)).startsWith(roundsMonthlyMonth));
      const resultRows = await MVOA.sheetsRead(MVOA.TABS.hsItemResults);
      results = rowsToObjs(resultRows, RESULT_COLS);
    } catch (e) {
      bodyEl.innerHTML = `<p class="error-text">Could not load: ${e.message}</p>`;
      return;
    }
    const [y, mo] = roundsMonthlyMonth.split('-').map(Number);
    const daysInMonth = new Date(y, mo, 0).getDate();

    const DIVIDER = 'border-right:2px solid #999;';
    const ROW_H = 'height:58px;vertical-align:middle;';

    const headerGroupCells = rounds.map((r, gi) => `<th colspan="${items.length}" style="padding:4px 6px;text-align:center;border-bottom:1px solid #ccc;position:sticky;top:0;z-index:3;background:#eef2f6;${gi < rounds.length - 1 ? DIVIDER : ''}">${escapeHtml(shiftLabel(r))}</th>`).join('');
    const headerItemCells = rounds.map((r, gi) => items.map((i, ii) => `<th style="padding:4px 6px;font-size:0.75rem;white-space:nowrap;position:sticky;top:32px;z-index:3;background:#eef2f6;${ii === items.length - 1 && gi < rounds.length - 1 ? DIVIDER : ''}">${escapeHtml(i.CheckItem)}</th>`).join('')).join('');

    const bodyRows = [];
    const nowForReport = new Date();
    for (let day = 1; day <= daysInMonth; day++) {
      const dateStr = `${roundsMonthlyMonth}-${String(day).padStart(2, '0')}`;
      const dayLogs = logs.filter(l => l.Timestamp && isoDate(new Date(l.Timestamp)) === dateStr);
      const cells = rounds.map((round, gi) => {
        const log = dayLogs.find(l => l.Shift === round);
        const divider = gi < rounds.length - 1 ? DIVIDER : '';
        if (!log) {
          // Distinguish "missed" (window already closed, nothing was ever
          // logged — same condition evaluateMissedRounds raises a task
          // for) from "not yet due" (window hasn't closed yet, or this is
          // a future date) — previously both looked identical as "—".
          const win = roundWindowsCache.find(r => r.RoundKey === round);
          const windowEnd = win ? new Date(y, mo - 1, day, parseInt(win.EndHour, 10) || 0, parseInt(win.EndMinute, 10) || 0) : null;
          const missed = windowEnd && windowEnd <= nowForReport;
          const cellHtml = missed
            ? `<td style="padding:4px 6px;text-align:center;${ROW_H}${divider}"><span style="color:#b3261e;font-weight:700;">✕</span><div class="muted" style="font-size:0.65rem;">Missed</div></td>`
            : `<td style="padding:4px 6px;text-align:center;color:#ccc;${ROW_H}${divider}">—</td>`;
          // Repeat the same cell across all of this round's item columns
          // (Main Gate / Location 2 / Location 3) — matches the shape the
          // per-item branch below produces.
          return items.map(() => cellHtml).join('');
        }
        return items.map((item, ii) => {
          const itemDivider = (ii === items.length - 1) ? divider : '';
          const r = results.find(rr => rr.LogID === log.LogID && rr.ItemID === item.ItemID);
          const remarks = r ? r.Remarks : '';
          const photoUrl = photoUrlFromRemarks(remarks);
          const loc = locationFromRemarks(remarks); // only set for PhotoLocation items (Location 2 / Location 3) — Main Gate has none
          // Time only shown alongside an actual photo — an item with no
          // photo (✕) has nothing that timestamp would even describe.
          // Prefer THIS photo's own capture time (Main Gate / Location 2
          // / Location 3 are a walk apart, so these differ by a few
          // minutes in practice) — fall back to the round's overall
          // submission Timestamp only for older rows logged before
          // per-photo capture time was recorded.
          const capturedAt = capturedAtFromRemarks(remarks);
          const timeStr = photoUrl ? new Date(capturedAt || log.Timestamp).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' }) : '';
          return `<td style="padding:4px 6px;text-align:center;${ROW_H}${itemDivider}">
            <div>${photoUrl ? `<a href="${escapeHtml(photoUrl)}" target="_blank" rel="noopener">📷</a>` : '<span style="color:#b3261e;">✕</span>'}</div>
            <div class="muted" style="font-size:0.7rem;white-space:nowrap;min-height:1em;">${loc ? escapeHtml(loc) : ''}</div>
            <div class="muted" style="font-size:0.65rem;white-space:nowrap;min-height:1em;">${timeStr}</div>
          </td>`;
        }).join('');
      }).join('');
      bodyRows.push(`<tr><td style="padding:4px 6px;font-weight:600;white-space:nowrap;position:sticky;left:0;z-index:1;background:#fff;${ROW_H}">${day}</td>${cells}</tr>`);
    }

    bodyEl.innerHTML = `
      <table class="mvoa-table" style="border-collapse:separate;border-spacing:0;">
        <thead>
          <tr><th rowspan="2" style="padding:4px 6px;position:sticky;top:0;left:0;z-index:4;background:#eef2f6;">Date</th>${headerGroupCells}</tr>
          <tr>${headerItemCells}</tr>
        </thead>
        <tbody>${bodyRows.join('')}</tbody>
      </table>
    `;
  }

  // ───────────────────────────────────────────────────────────
  // WEEKLY ROUNDS REPORT — Security's Daily Rounds Photos (Round1/
  // Round2), one week at a time, day by day, with a link to every
  // photo taken. Built as its own report (rather than folding into
  // the generic Monthly Report matrix) because the whole point of
  // this checklist is the photo itself — a Pass/Fail cell tells you
  // nothing here. Photo URLs are pulled from each item result's
  // Remarks text ("Photo: <url>" / "Location: <text> | Photo: <url>"),
  // the same convention renderChecklistForm already writes on submit.
  // ───────────────────────────────────────────────────────────
  let weeklyRoundsWeekStart = mondayOfWeek(new Date());

  function renderWeeklyRoundsReport(container) {
    container.innerHTML = `
      <div class="mvoa-row" style="margin-bottom:10px;">
        <button id="hs-back-reports" class="btn-secondary">← Reports</button>
        <strong>📷 Weekly Rounds Report — Security</strong>
      </div>
      <div class="mvoa-row" style="margin-bottom:12px;gap:8px;">
        <button id="hs-week-prev" class="btn-secondary">← Prev Week</button>
        <span class="muted">Week of ${weeklyRoundsWeekStart.toLocaleDateString('en-GB', { day: 'numeric', month: 'short', year: 'numeric' })}</span>
        <button id="hs-week-next" class="btn-secondary">Next Week →</button>
      </div>
      <div id="hs-weekly-rounds-body"><p class="muted">Loading…</p></div>
    `;
    container.querySelector('#hs-back-reports').addEventListener('click', () => renderReportsMenu(container));
    container.querySelector('#hs-week-prev').addEventListener('click', () => {
      weeklyRoundsWeekStart = new Date(weeklyRoundsWeekStart.getTime() - 7 * 86400000);
      renderWeeklyRoundsReport(container);
    });
    container.querySelector('#hs-week-next').addEventListener('click', () => {
      weeklyRoundsWeekStart = new Date(weeklyRoundsWeekStart.getTime() + 7 * 86400000);
      renderWeeklyRoundsReport(container);
    });
    loadWeeklyRoundsBody(container);
  }

  function photoUrlFromRemarks(remarks) {
    const m = (remarks || '').match(/Photo:\s*(\S+)/);
    return m ? m[1] : '';
  }
  function locationFromRemarks(remarks) {
    const m = (remarks || '').match(/Location:\s*([^|]+)\s*\|/);
    return m ? m[1].trim() : '';
  }
  // The actual moment THIS photo was taken (see hs-photo-capture),
  // distinct from the round's own log Timestamp (when the whole round
  // — every location — was finally submitted). Older rows logged
  // before this existed have no "Time:" segment; callers fall back to
  // log.Timestamp for those, same as before this fix.
  function capturedAtFromRemarks(remarks) {
    const m = (remarks || '').match(/Time:\s*(\S+)/);
    return m ? m[1] : '';
  }

  async function loadWeeklyRoundsBody(container) {
    const bodyEl = container.querySelector('#hs-weekly-rounds-body');
    if (!bodyEl) return; // user navigated away before this resolved
    const template = templatesCache.find(t => t.QRTarget === 'Security' && (t.RoundBased === 'TRUE' || t.RoundBased === 'true'));
    if (!template) { bodyEl.innerHTML = `<p class="muted">Daily Rounds Photos template not found — check HSChecklistTemplates has a Security row with RoundBased=TRUE.</p>`; return; }
    const items = itemsCache.filter(i => i.TemplateID === template.TemplateID).sort((a, b) => (parseInt(a.SeqNo, 10) || 0) - (parseInt(b.SeqNo, 10) || 0));
    let logs, results;
    try {
      const logRows = await MVOA.sheetsRead(MVOA.TABS.hsLog);
      logs = rowsToObjs(logRows, LOG_COLS).filter(l => l.TemplateID === template.TemplateID);
      const resultRows = await MVOA.sheetsRead(MVOA.TABS.hsItemResults);
      results = rowsToObjs(resultRows, RESULT_COLS);
    } catch (e) {
      bodyEl.innerHTML = `<p class="error-text">Could not load: ${e.message}</p>`;
      return;
    }
    const days = [];
    for (let i = 0; i < 7; i++) days.push(new Date(weeklyRoundsWeekStart.getTime() + i * 86400000));
    bodyEl.innerHTML = days.map(d => {
      const dayLogs = logs.filter(l => new Date(l.Timestamp).toDateString() === d.toDateString());
      const roundsHtml = activeRoundKeys().map(round => {
        const log = dayLogs.find(l => l.Shift === round);
        const roundLabel = shiftLabel(round);
        if (!log) return `<div style="margin:6px 0;"><strong>${roundLabel}:</strong> <span class="muted">Not logged</span></div>`;
        const itemsHtml = items.map(item => {
          const r = results.find(rr => rr.LogID === log.LogID && rr.ItemID === item.ItemID);
          const remarks = r ? r.Remarks : '';
          const photoUrl = photoUrlFromRemarks(remarks);
          const loc = locationFromRemarks(remarks);
          return `<div style="margin:2px 0 2px 12px;font-size:0.85rem;">${escapeHtml(item.CheckItem)}${loc ? ' — ' + escapeHtml(loc) : ''}: ${photoUrl ? `<a href="${escapeHtml(photoUrl)}" target="_blank" rel="noopener">📷 View photo</a>` : '<span style="color:#b3261e;">No photo — Fail</span>'}</div>`;
        }).join('');
        return `<div style="margin:6px 0;"><strong>${roundLabel}</strong> <span class="muted">— ${escapeHtml(log.PerformedBy)}</span>${itemsHtml}</div>`;
      }).join('');
      return `
        <div class="card" style="margin:0 0 12px;">
          <h4 style="margin:0 0 6px;color:var(--mvoa-blue);">${d.toLocaleDateString('en-GB', { weekday: 'long', day: 'numeric', month: 'short' })}</h4>
          ${roundsHtml}
        </div>
      `;
    }).join('');
  }

  // ───────────────────────────────────────────────────────────
  // IN/OUT MONTHLY REPORT — a richer view than the generic Monthly
  // Report matrix (which can't show CustomScreen data at all, since
  // In/Out Log doesn't write to HSChecklistLog/HSChecklistItemResults —
  // it has its own dedicated HSInOutLog sheet). One section per type
  // (Sewage/Garbage/Water Tanker/Garden Waste), every entry for the
  // chosen month with its time and a link to the photo where one was
  // taken (Sewage/Water Tanker require one; Garbage/Garden Waste don't).
  // ───────────────────────────────────────────────────────────
  let inOutMonthlyMonth = (() => { const n = new Date(); return `${n.getFullYear()}-${String(n.getMonth() + 1).padStart(2, '0')}`; })();

  function renderInOutMonthlyReport(container) {
    container.innerHTML = `
      <div class="mvoa-row" style="margin-bottom:10px;">
        <button id="hs-back-reports" class="btn-secondary">← Reports</button>
        <strong>🚚 In/Out Monthly Report</strong>
      </div>
      <div class="mvoa-row" style="margin-bottom:12px;gap:8px;">
        <label class="muted">Month: <input id="hs-inout-month" type="month" value="${inOutMonthlyMonth}"></label>
      </div>
      <p class="muted" style="margin:0 0 8px;font-size:0.78rem;">📷 photo · 📝 manual entry (no signal, logged live) · <span style="color:#8a6d00;font-weight:600;">✏️ backfilled (added after the fact)</span></p>
      <div id="hs-inout-monthly-body" style="max-height:72vh;overflow:auto;-webkit-overflow-scrolling:touch;"><p class="muted">Loading…</p></div>
    `;
    container.querySelector('#hs-back-reports').addEventListener('click', () => renderReportsMenu(container));
    container.querySelector('#hs-inout-month').addEventListener('change', (e) => {
      inOutMonthlyMonth = e.target.value;
      loadInOutMonthlyBody(container);
    });
    loadInOutMonthlyBody(container);
  }

  // Same matrix shape as the Rounds Monthly Report — one row per day,
  // one column-group per Type (Sewage/Garbage/Water Tanker/Garden
  // Waste), 2 sub-columns per group (In/Out). Photo-required types
  // (Sewage, Water Tanker — see IN_OUT_TYPES.needsPhoto) show a photo
  // link + time per entry; the other two show time only, since they
  // never have a photo to show. A cell can hold more than one entry a
  // day (e.g. two IN/OUT cycles), stacked — unlike Rounds, which is
  // capped at one submission per round per day.
  async function loadInOutMonthlyBody(container) {
    const bodyEl = container.querySelector('#hs-inout-monthly-body');
    if (!bodyEl) return;
    let logs;
    try {
      const rows = await MVOA.sheetsRead(TAB_HS_INOUT_LOG);
      // Same local-vs-UTC date bucketing fix as the Rounds Monthly Report
      // above — any In/Out entry logged between local midnight and ~5:30
      // AM (IST) has a UTC Timestamp that's already rolled onto the
      // previous calendar date, so a raw string-prefix match would
      // misfile it a day early. Convert to local before comparing.
      logs = rowsToObjs(rows, INOUT_LOG_COLS).filter(l => l.Timestamp && isoDate(new Date(l.Timestamp)).startsWith(inOutMonthlyMonth));
    } catch (e) {
      bodyEl.innerHTML = `<p class="error-text">Could not load: ${e.message}</p>`;
      return;
    }
    const [y, mo] = inOutMonthlyMonth.split('-').map(Number);
    const daysInMonth = new Date(y, mo, 0).getDate();
    const DIVIDER = 'border-right:2px solid #999;';
    const DIRECTIONS = ['IN', 'OUT'];

    const headerGroupCells = IN_OUT_TYPES.map((t, gi) => `<th colspan="2" style="padding:4px 6px;text-align:center;border-bottom:1px solid #ccc;position:sticky;top:0;z-index:3;background:#eef2f6;${gi < IN_OUT_TYPES.length - 1 ? DIVIDER : ''}">${escapeHtml(t.key)}</th>`).join('');
    const headerDirCells = IN_OUT_TYPES.map((t, gi) => DIRECTIONS.map((d, di) => `<th style="padding:4px 6px;font-size:0.75rem;text-align:center;position:sticky;top:32px;z-index:3;background:#eef2f6;${di === 1 && gi < IN_OUT_TYPES.length - 1 ? DIVIDER : ''}">${d}</th>`).join('')).join('');

    const bodyRows = [];
    for (let day = 1; day <= daysInMonth; day++) {
      const dateStr = `${inOutMonthlyMonth}-${String(day).padStart(2, '0')}`;
      const dayLogs = logs.filter(l => l.Timestamp && isoDate(new Date(l.Timestamp)) === dateStr);
      const cells = IN_OUT_TYPES.map((t, gi) => DIRECTIONS.map((dir, di) => {
        const divider = (di === 1 && gi < IN_OUT_TYPES.length - 1) ? DIVIDER : '';
        const entries = dayLogs.filter(l => l.Type === t.key && l.Direction === dir).sort((a, b) => a.Timestamp.localeCompare(b.Timestamp));
        if (!entries.length) return `<td style="padding:4px 6px;text-align:center;color:#ccc;${divider}">—</td>`;
        const linesHtml = entries.map(e => {
          const timeStr = new Date(e.Timestamp).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
          // ADDED Sept 2026 — a Backfilled entry (see openBackfillEntry /
          // the INOUT_LOG_COLS comment) gets its own icon AND its own
          // color for the whole line, per explicit instruction ("reflect
          // in the monthly report in a different color"), so it's
          // visually distinct at a glance and not just on hover — not to
          // be confused with the pre-existing 📝 "manual entry, no
          // signal, but still logged live at the actual moment" case,
          // which keeps its original look unchanged.
          const isBackfilled = !!e.BackfilledAt;
          const backfillTitle = `Backfilled entry — added ${formatDate(e.BackfilledAt)}${e.VehicleDetails ? ' — ' + escapeHtml(e.VehicleDetails) : ''}`;
          // No photo icon at all for non-photo types — showing a ✕ would
          // wrongly read as a Fail when a photo was never required here.
          // For photo-required types, a manual (no-signal) entry shows its
          // own icon with the typed vehicle details on hover — a real ✕
          // is now reserved for the case that actually shouldn't happen
          // any more (neither a photo, nor manually-entered details, nor
          // a backfilled entry).
          const photoMark = isBackfilled ? `<span title="${backfillTitle}" style="cursor:help;">✏️</span>`
            : e.PhotoURL ? `<a href="${escapeHtml(e.PhotoURL)}" target="_blank" rel="noopener">📷</a>`
            : e.VehicleDetails ? `<span title="Manual entry (no signal) — ${escapeHtml(e.VehicleDetails)}" style="cursor:help;">📝</span>`
            : '<span style="color:#b3261e;">✕</span>';
          const lineStyle = isBackfilled ? 'color:#8a6d00;font-weight:600;' : '';
          const lineTitle = isBackfilled && !t.needsPhoto ? ` title="${backfillTitle}"` : '';
          return t.needsPhoto
            ? `<div style="${lineStyle}">${photoMark} <span style="font-size:0.7rem;${lineStyle}">${timeStr}</span></div>`
            : `<div class="${isBackfilled ? '' : 'muted'}" style="font-size:0.75rem;${lineStyle}"${lineTitle}>${timeStr}${isBackfilled ? ' ✏️' : ''}</div>`;
        }).join('');
        return `<td style="padding:4px 6px;text-align:center;${divider}">${linesHtml}</td>`;
      }).join('')).join('');
      bodyRows.push(`<tr><td style="padding:4px 6px;font-weight:600;white-space:nowrap;position:sticky;left:0;z-index:1;background:#fff;">${day}</td>${cells}</tr>`);
    }

    bodyEl.innerHTML = `
      <table class="mvoa-table" style="border-collapse:separate;border-spacing:0;">
        <thead>
          <tr><th rowspan="2" style="padding:4px 6px;position:sticky;top:0;left:0;z-index:4;background:#eef2f6;">Date</th>${headerGroupCells}</tr>
          <tr>${headerDirCells}</tr>
        </thead>
        <tbody>${bodyRows.join('')}</tbody>
      </table>
    `;
  }

  // ───────────────────────────────────────────────────────────
  // INSPECTION SCHEDULE — a pure overview: which frequencies apply to
  // which category, with no item-level detail at all. Derived entirely
  // from existing HSCategories/HSChecklistTemplates — adding, removing,
  // or re-timing a template automatically updates this, no separate
  // data to maintain.
  // ───────────────────────────────────────────────────────────
  function renderInspectionSchedule(container) {
    container.innerHTML = `
      <div class="mvoa-row" style="margin-bottom:10px;">
        <button id="hs-back-reports" class="btn-secondary">← Reports</button>
        <strong>🗂️ Inspection Schedule</strong>
        <button id="hs-schedule-pdf" class="btn-secondary">🖨 Print to PDF</button>
      </div>
      <p class="muted" style="margin:0 0 12px;">Which frequency applies to each equipment/category — no item-level detail, just the cadence.</p>
      <div style="max-height:72vh;overflow:auto;">
        <table class="mvoa-table" style="table-layout:fixed;width:100%;border-collapse:separate;border-spacing:0;">
          <thead><tr>
            <th style="width:220px;text-align:left;position:sticky;top:0;left:0;z-index:4;background:#eef2f6;">Equipment / Category</th>
            <th style="text-align:center;position:sticky;top:0;z-index:3;background:#eef2f6;">Daily</th><th style="text-align:center;position:sticky;top:0;z-index:3;background:#eef2f6;">Weekly</th><th style="text-align:center;position:sticky;top:0;z-index:3;background:#eef2f6;">Monthly</th><th style="text-align:center;position:sticky;top:0;z-index:3;background:#eef2f6;">Bi-Monthly</th><th style="text-align:center;position:sticky;top:0;z-index:3;background:#eef2f6;">6-Monthly</th>
          </tr></thead>
          <tbody id="hs-schedule-body"></tbody>
        </table>
      </div>
    `;
    container.querySelector('#hs-back-reports').addEventListener('click', () => renderReportsMenu(container));

    const rows = categoriesCache.map(c => {
      const cellFor = (freq) => {
        const t = templatesCache.find(t => t.QRTarget === c.CategoryKey && t.Frequency === freq);
        return t ? frequencyRuleText(t) || '✓' : '';
      };
      return { label: c.Label, group: c.Group || '', Daily: cellFor('Daily'), Weekly: cellFor('Weekly'), Monthly: cellFor('Monthly'), BiMonthly: cellFor('BiMonthly'), SixMonthly: cellFor('SixMonthly') };
    });

    const cellHtml = (val) => val ? `<span style="color:green;font-weight:700;">✓</span><br><span class="muted" style="font-size:0.72rem;">${escapeHtml(val === '✓' ? '' : val)}</span>` : '<span class="muted">—</span>';
    container.querySelector('#hs-schedule-body').innerHTML = rows.map(r => `
      <tr>
        <td style="position:sticky;left:0;z-index:1;background:#fff;">${escapeHtml(r.label)}${r.group ? `<br><span class="muted" style="font-size:0.72rem;">${escapeHtml(r.group)}</span>` : ''}</td>
        <td style="text-align:center;">${cellHtml(r.Daily)}</td>
        <td style="text-align:center;">${cellHtml(r.Weekly)}</td>
        <td style="text-align:center;">${cellHtml(r.Monthly)}</td>
        <td style="text-align:center;">${cellHtml(r.BiMonthly)}</td>
        <td style="text-align:center;">${cellHtml(r.SixMonthly)}</td>
      </tr>
    `).join('');

    container.querySelector('#hs-schedule-pdf').addEventListener('click', () => {
      const pdfRows = rows.map(r => ({
        Category: r.label + (r.group ? ` (${r.group})` : ''),
        Daily: r.Daily ? '✓' : '—', Weekly: r.Weekly || '—', Monthly: r.Monthly || '—', BiMonthly: r.BiMonthly || '—', '6-Monthly': r.SixMonthly || '—'
      }));
      printTablePdf('Inspection Schedule', ['Category', 'Daily', 'Weekly', 'Monthly', 'BiMonthly', '6-Monthly'], pdfRows);
    });
  }

  // ───────────────────────────────────────────────────────────
  // HOUSEKEEPING SCHEDULE — a detailed, item-level version of the
  // Inspection Schedule above, specifically for Housekeeping. The
  // general schedule only shows which FREQUENCY applies per category
  // (Daily/Weekly/Monthly/BiMonthly/SixMonthly) — it has no concept of which
  // zone/task happens on which actual day of the week. Housekeeping's
  // real schedule lives at the ITEM level via DayApplicability (e.g.
  // "Zone A: Mon/Wed/Fri", "Zone B: Tue/Thu") — the same field
  // templateScheduleLabel() already summarizes for the checklist-
  // picker screen, just expanded here into a full Mon-Sun matrix, one
  // row per zone/task, grouped under its template (e.g. Zone Rotation
  // vs Building Cleaning). An item with no DayApplicability on a Daily
  // template is scheduled every day; DayApplicability === 'WeeklyOnce'
  // has no fixed weekday at all, shown as a note instead of a checked
  // day. The Housekeeping category itself is looked up by label match
  // rather than a hardcoded key, same as the rest of this file's
  // data-driven approach — if no category's label contains
  // "Housekeeping", this screen says so instead of guessing.
  //
  // SPECIAL CASE — Zone Rotation (ShowZoneOfDay=TRUE): here the 7
  // checklist items themselves run every day (that's genuinely correct
  // — DayApplicability is blank on them), but WHICH physical zone
  // they're applied to changes by day (Mon=Zone1..Fri=Zone5, Sat/Sun=
  // catch-up), and that per-day zone number is what the user actually
  // wants to see here, not a same-every-day checkmark. So for any
  // template with ShowZoneOfDay=TRUE, every item row shows the zone
  // label (via LANDSCAPE_ZONE_BY_DOW, the same table the checklist
  // screen's own "today's zone" banner uses) instead of a ✓/— cell.
  // ───────────────────────────────────────────────────────────
  const HK_SCHEDULE_DAYS = ['Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat', 'Sun'];
  const HK_SCHEDULE_DOW_INDEX = { Mon: 1, Tue: 2, Wed: 3, Thu: 4, Fri: 5, Sat: 6, Sun: 0 };

  function isZoneRotationTemplate(t) {
    return t.ShowZoneOfDay === 'TRUE' || t.ShowZoneOfDay === 'true' || t.ShowZoneOfDay === true || t.ShowZoneOfDay === '1';
  }
  function zoneLabelForScheduleDay(day) {
    if (day === 'Sun') return null; // no activity shown on Sunday in this report
    return LANDSCAPE_ZONE_BY_DOW[HK_SCHEDULE_DOW_INDEX[day]] || 'Catch-up';
  }

  function housekeepingCategory() {
    return categoriesCache.find(c => /housekeeping/i.test(c.Label || '') || /housekeeping/i.test(c.CategoryKey || ''));
  }

  function itemDayFlags(item, templateFrequency) {
    const raw = (item.DayApplicability || '').trim();
    let flags;
    if (!raw) {
      // No explicit day list: a Daily template's item runs every day;
      // anything else (Weekly/Monthly/BiMonthly with no override) has
      // no fixed weekday of its own — leave the row blank rather than
      // guess one.
      flags = HK_SCHEDULE_DAYS.map(() => templateFrequency === 'Daily');
    } else if (raw === 'WeeklyOnce') {
      return { flags: HK_SCHEDULE_DAYS.map(() => false), note: 'Weekly (any day)' };
    } else {
      const days = raw.split(',').map(s => s.trim());
      flags = HK_SCHEDULE_DAYS.map(d => days.includes(d));
    }
    // Housekeeping Schedule report: no activities are shown on Sunday
    // (staff off day), regardless of the underlying DayApplicability
    // data — this only affects this report's display, not actual
    // checklist-filling/due logic elsewhere.
    flags[HK_SCHEDULE_DAYS.indexOf('Sun')] = false;
    return { flags, note: '' };
  }

  function renderHousekeepingSchedule(container) {
    container.innerHTML = `
      <div class="mvoa-row" style="margin-bottom:10px;">
        <button id="hs-back-reports" class="btn-secondary">← Reports</button>
        <strong>🧹 Housekeeping Schedule</strong>
        <button id="hs-hk-schedule-pdf" class="btn-secondary">🖨 Print to PDF</button>
      </div>
      <p class="muted" style="margin:0 0 12px;">Which zone/task is scheduled on which day of the week, per Housekeeping checklist.</p>
      <div id="hs-hk-schedule-body"><p class="muted">Loading…</p></div>
    `;
    container.querySelector('#hs-back-reports').addEventListener('click', () => renderReportsMenu(container));

    const bodyEl = container.querySelector('#hs-hk-schedule-body');
    const cat = housekeepingCategory();
    if (!cat) {
      bodyEl.innerHTML = '<p class="muted">No Housekeeping category found — check HSCategories has a row whose Label contains "Housekeeping".</p>';
      return;
    }

    const templates = templatesCache.filter(t => t.QRTarget === cat.CategoryKey && !t.CustomScreen);
    if (!templates.length) {
      bodyEl.innerHTML = '<p class="muted">No checklist templates set up yet for Housekeeping.</p>';
      return;
    }

    const groups = templates.map(t => {
      const items = itemsCache
        .filter(i => i.TemplateID === t.TemplateID && (i.Active === 'TRUE' || i.Active === 'true' || i.Active === true || i.Active === '1'))
        .sort((a, b) => (parseInt(a.SeqNo, 10) || 0) - (parseInt(b.SeqNo, 10) || 0))
        .map(i => ({ item: i, ...itemDayFlags(i, t.Frequency) }));
      return { template: t, items };
    }).filter(g => g.items.length);

    if (!groups.length) {
      bodyEl.innerHTML = '<p class="muted">No checklist items set up yet for Housekeeping.</p>';
      return;
    }

    bodyEl.innerHTML = `
      <div style="max-height:72vh;overflow:auto;">
        <table class="mvoa-table" style="table-layout:fixed;width:100%;min-width:900px;border-collapse:separate;border-spacing:0;">
          <colgroup>
            <col style="width:260px;">
            ${HK_SCHEDULE_DAYS.map(() => '<col style="width:calc((100% - 260px) / 7);">').join('')}
          </colgroup>
          <thead><tr>
            <th style="text-align:left;position:sticky;top:0;left:0;z-index:4;background:#eef2f6;padding:6px 8px;">Zone / Task</th>
            ${HK_SCHEDULE_DAYS.map(d => `<th style="text-align:center;position:sticky;top:0;z-index:3;background:#eef2f6;padding:6px 4px;">${d}</th>`).join('')}
          </tr></thead>
          <tbody>
            ${groups.map(g => `
              <tr><td colspan="${HK_SCHEDULE_DAYS.length + 1}" style="background:#f5f7fa;font-weight:700;padding:6px 8px;white-space:normal;word-wrap:break-word;">${escapeHtml(g.template.Name)}${isZoneRotationTemplate(g.template) ? ' <span class="muted" style="font-weight:400;font-size:0.75rem;">— same tasks, different zone each weekday; Sat = catch-up; no activity Sun</span>' : ''}</td></tr>
              ${g.items.map(row => `
                <tr>
                  <td style="position:sticky;left:0;z-index:1;background:#fff;padding:6px 8px;white-space:normal;word-wrap:break-word;overflow-wrap:break-word;">${escapeHtml(row.item.CheckItem)}</td>
                  ${row.note
                    ? `<td colspan="${HK_SCHEDULE_DAYS.length}" style="text-align:center;" class="muted">${escapeHtml(row.note)}</td>`
                    : isZoneRotationTemplate(g.template)
                      ? HK_SCHEDULE_DAYS.map(d => { const zl = zoneLabelForScheduleDay(d); return `<td style="text-align:center;font-size:0.78rem;padding:6px 4px;">${zl ? escapeHtml(zl) : '<span class="muted">—</span>'}</td>`; }).join('')
                      : row.flags.map(f => `<td style="text-align:center;padding:6px 4px;">${f ? '<span style="color:green;font-weight:700;">✓</span>' : '<span class="muted">—</span>'}</td>`).join('')}
                </tr>
              `).join('')}
            `).join('')}
          </tbody>
        </table>
      </div>
    `;

    container.querySelector('#hs-hk-schedule-pdf').addEventListener('click', () => {
      const pdfRows = [];
      groups.forEach(g => {
        const zoneRotation = isZoneRotationTemplate(g.template);
        const header = { 'Zone / Task': g.template.Name };
        HK_SCHEDULE_DAYS.forEach(d => header[d] = '');
        pdfRows.push(header);
        g.items.forEach(row => {
          const rowObj = { 'Zone / Task': row.item.CheckItem };
          if (row.note) {
            HK_SCHEDULE_DAYS.forEach((d, i) => rowObj[d] = i === 0 ? row.note : '');
          } else if (zoneRotation) {
            HK_SCHEDULE_DAYS.forEach(d => rowObj[d] = zoneLabelForScheduleDay(d) || '—');
          } else {
            HK_SCHEDULE_DAYS.forEach((d, i) => rowObj[d] = row.flags[i] ? '✓' : '—');
          }
          pdfRows.push(rowObj);
        });
      });
      printTablePdf('Housekeeping Schedule', ['Zone / Task', ...HK_SCHEDULE_DAYS], pdfRows);
    });
  }

  // ───────────────────────────────────────────────────────────
  // DG RUNNING HOURS — the meter reading logged each shift is
  // cumulative, not "hours run this shift". This computes actual
  // hours run per shift as the difference to the NEXT chronological
  // reading (so Shift 1's hours = Shift 2's reading minus Shift 1's;
  // Shift 3's hours = the following day's Shift 1 reading minus
  // today's Shift 3 reading) — same logic regardless of which shift,
  // since it's just "next reading minus this one" in time order.
  // ───────────────────────────────────────────────────────────
  // ───────────────────────────────────────────────────────────
  // DG SET OPERATIONS — Run Hours, kWh Generated, Diesel Consumed,
  // Diesel Top Up, and Fuel Efficiency, per Date × Shift, with a
  // Total column. Replaces the old single-metric "DG Running Hours"
  // report. Shares one data-loading function between the Weekly and
  // Monthly views (same 5 rows, just a different date range).
  //
  // Diesel math (per DG_Set.docx, confirmed with user; simplified
  // 17-Aug-2026, then REVISED again 26-Aug-2026 — see conversation):
  // tank capacity 200L, so a level reading of X% = X/100 * 200 litres.
  // The 17-Aug design tried making "Diesel Level Before Top Up" the
  // primary shift-start reading (force-required every shift). In
  // practice technicians kept entering 0% there and clicking through
  // the "same as last reading" recheck-confirm warning without
  // actually rechecking the gauge — a real, non-null 0 that silently
  // overrode the correct "Fuel Level" reading and zeroed out Diesel
  // Consumed for real shifts (see the 26-Aug-2026 3rd-shift log this
  // was caught on). Per user direction that day, Before/After Top Up
  // are no longer used for this measurement at all: "Fuel Level" (the
  // plain %, filled every shift) is now the ONLY shift-start reading,
  // and it's no longer force-included on the checklist form (see
  // renderChecklistForm's items filter). "Diesel Topped Up" is still a
  // SEPARATE, directly-entered litres quantity (not a gauge reading),
  // logged any time during the shift through the standalone "Log
  // Diesel Top-Up" screen (which, under the hood, still stores that
  // figure on the "Diesel Level After Top Up" item — that item's own
  // meaning was already repurposed to litres, not a % reading, and
  // stays exactly as-is; only the Before item was dropped) —
  // independent of the checklist, since a top-up can happen well after
  // shift start, and the exact litres added is usually known directly
  // (a delivery / dip-stick reading) rather than derivable from a
  // second gauge reading.
  //
  //   consumed (this shift) = (this shift's Fuel Level − next shift's
  //     Fuel Level), litres, PLUS however many litres were topped up
  //     this shift (0 if none logged).
  //
  // Why adding the topped-up litres back in is correct: a top-up
  // partway through the shift pushes the tank level UP, which would
  // otherwise make the shift look like it consumed less than it
  // really did (or even net-negative). Physically:
  //   level_next = level_this − consumed + toppedUp
  //   ⇒ consumed = (level_this − level_next) + toppedUp
  // — exactly the formula above.
  //
  // "Diesel Level Before Top Up" (ITM ref: beforeItem below) is kept
  // around in code only as a last-resort fallback for a shift whose
  // log somehow has no Fuel Level entry at all — it should never win
  // over a real Fuel Level reading again. See the "Fuel Level wins
  // whenever present" assignment below.
  // Numeric items WITH a FailThreshold auto-evaluate to a Pass/Fail
  // verdict — THAT goes in Result, while the technician's actual
  // entered number instead gets stashed in Remarks as "Entered: 87%
  // (fails if below 40%)" or "Recorded: 1883.2hrs" (see the
  // HSChecklistItems Numeric/FailThreshold note at the top of this
  // file). A Numeric item with no threshold (e.g. Running Hours) has
  // no verdict to compute, so it just puts the value straight in
  // Result. Try Result first — cheap, and correct for the no-threshold
  // case — then fall back to pulling the number back out of Remarks
  // for the Pass/Fail-verdict case, so callers don't need to know
  // which flavor a given item is.
  function extractNumericResult(row) {
    const direct = parseFloat(row.Result);
    if (!isNaN(direct)) return direct;
    const m = (row.Remarks || '').match(/(?:entered|recorded):\s*(-?\d+(?:\.\d+)?)/i);
    return m ? parseFloat(m[1]) : NaN;
  }

  async function loadDgOperationsData() {
    const hoursItem = itemsCache.find(i => /running hours/i.test(i.CheckItem));
    const kwhItem = itemsCache.find(i => /cumulated kwh/i.test(i.CheckItem));
    const beforeItem = itemsCache.find(i => /diesel level before top up/i.test(i.CheckItem));
    const afterItem = itemsCache.find(i => /diesel level after top up/i.test(i.CheckItem));
    const legacyLevelItem = itemsCache.find(i => /^fuel level$/i.test((i.CheckItem || '').trim()));
    const results = await loadItemResults();
    const relevantIds = [hoursItem, kwhItem, beforeItem, afterItem, legacyLevelItem].filter(Boolean).map(i => i.ItemID);
    // Keyed by "date|shift", NOT by LogID. Running Hours / kWh / Diesel
    // Before-After live on the DG Set Operations round's log, while the
    // legacy Fuel Level reading lives on a DIFFERENT round's log (the
    // older DG Set - Daily checklist) — same equipment, same date and
    // shift, but a different LogID, so keying strictly by LogID left
    // the two never joining up and Fuel Level silently never reaching
    // the diesel math. Grouping by date+shift instead merges whichever
    // round(s) were actually submitted for that shift into one row.
    const byDateShift = {};
    results.forEach(r => {
      if (!relevantIds.includes(r.ItemID)) return;
      const log = logsCache.find(l => l.LogID === r.LogID);
      if (!log || !log.Shift) return;
      // NOTE: this stays keyed by the reading's raw calendar date, NOT
      // shiftDayBucket() — this key only exists to merge same-shift
      // submissions that land under one LogID, and the actual period
      // scoping downstream (inPeriodRows) already keys off each row's
      // real timestamp directly. Switching this to the shift-start
      // bucket wouldn't change which period a row counts toward (that
      // logic doesn't look at this key), but it WOULD risk merging two
      // genuinely distinct logs into one row if they land on the same
      // bucketed day+shift, silently corrupting both. Not worth the
      // risk for no actual benefit.
      const dateKey = new Date(log.Timestamp).toDateString();
      const key = dateKey + '|' + log.Shift;
      if (!byDateShift[key]) byDateShift[key] = { dateKey, shift: log.Shift, timestamp: log.Timestamp };
      const entry = byDateShift[key];
      if (log.Timestamp < entry.timestamp) entry.timestamp = log.Timestamp; // earliest of the merged rounds anchors sort order
      const val = extractNumericResult(r);
      if (isNaN(val)) return;
      // A duplicate/resubmitted log for the same shift (a real,
      // documented occurrence in this app — see the "duplicate-log
      // scenario that caused HSLOG-0240/HSLOG-0244" note over in the
      // Monthly Report code, which already guards against it by always
      // preferring the MOST RECENT log for a given day+shift) can put
      // TWO results for the same item under the same date+shift key
      // here. Without this guard, whichever one happened to come later
      // in `results` — an order the Sheets API does not guarantee is
      // chronological — would silently win, even if it were the OLDER,
      // stale submission; that stale value then feeds straight into the
      // Diesel Consumed math as this shift's (or the NEXT shift's)
      // reading, producing a wrong number with no visible error. Each
      // field below is only overwritten by a result whose own log is at
      // least as recent as whatever's already stored for that field, so
      // the latest submission always wins, deterministically.
      function setIfNewer(field, atField) {
        if (entry[atField] === undefined || log.Timestamp >= entry[atField]) {
          entry[field] = val;
          entry[atField] = log.Timestamp;
        }
      }
      if (hoursItem && r.ItemID === hoursItem.ItemID) setIfNewer('hours', '_hoursAt');
      if (kwhItem && r.ItemID === kwhItem.ItemID) setIfNewer('kwh', '_kwhAt');
      if (beforeItem && r.ItemID === beforeItem.ItemID) setIfNewer('dieselBefore', '_dieselBeforeAt');
      if (afterItem && r.ItemID === afterItem.ItemID) setIfNewer('dieselAfter', '_dieselAfterAt');
      if (legacyLevelItem && r.ItemID === legacyLevelItem.ItemID) setIfNewer('legacyLevel', '_legacyAt');
    });
    const rows = Object.values(byDateShift).sort((a, b) => a.timestamp.localeCompare(b.timestamp));
    // Fuel Level (legacy item) now WINS whenever it's present, rather
    // than only being used as a fallback for a blank Before reading.
    // Root-caused 26-Aug-2026 (see HSLOG for that date, 3rd shift):
    // "Diesel Level Before Top Up" was still being force-required on
    // every shift's checklist (see renderChecklistForm — since removed),
    // and technicians were routinely entering 0% there and clicking
    // through the "same as last reading" recheck-confirm warning
    // without actually rechecking the gauge — a real, non-null 0 that
    // silently WON over the correct Fuel Level reading under the old
    // "only fall back when Before is null" rule, zeroing out that
    // shift's Diesel Consumed even though Fuel Level itself was
    // recorded correctly. Per user direction, Before/After Top Up are
    // deliberately not used for this measurement any more — Fuel Level
    // (this shift vs next shift) plus whatever's logged through "Log
    // Diesel Top-Up" is the whole of the math now. Before is kept only
    // as a last-resort fallback for a shift that somehow has no Fuel
    // Level entry at all (e.g. very old data predating Fuel Level).
    rows.forEach(r => {
      if (r.legacyLevel != null) r.dieselBefore = r.legacyLevel;
    });
    const TANK_CAPACITY = 200; // litres, per DG_Set.docx
    const pctToLitres = (pct) => (pct / 100) * TANK_CAPACITY;
    const round2 = (n) => Math.round(n * 100) / 100;
    // "Cumulated running hours of DG" readings are stored HH.MM-style —
    // the two digits after the decimal point are a literal MINUTES label
    // (00-59), not a true fraction of an hour. E.g. 1921.19 means "1921
    // hours, 19 minutes", NOT "1921 + 19/100 hours". That's fine for
    // display, but it must NOT be subtracted directly: 1921.10 − 1920.45
    // (i.e. 1921h10m − 1920h45m, a real 25-minute run) would naively
    // compute 0.65, which isn't even a valid HH.MM figure — the minutes
    // "borrowed" across the hour boundary. Convert each reading to true
    // decimal hours first, subtract, THEN round — that gives the correct
    // elapsed run time (25 min → 0.42 true hours) and keeps per-shift
    // totals meaningfully summable in the report below.
    const hhmmLabelToTrueHours = (v) => {
      if (v == null || isNaN(v)) return null;
      const wholeHours = Math.floor(v + 1e-9); // +epsilon guards float noise like 1920.999999999
      const minutesLabel = Math.round((v - wholeHours) * 100); // 0-59
      return wholeHours + minutesLabel / 60;
    };
    for (let i = 0; i < rows.length; i++) {
      const r = rows[i], next = rows[i + 1];
      r.hoursRun = (next && r.hours != null && next.hours != null)
        ? round2(hhmmLabelToTrueHours(next.hours) - hhmmLabelToTrueHours(r.hours))
        : null;
      r.kwhGenerated = (next && r.kwh != null && next.kwh != null) ? round2(next.kwh - r.kwh) : null;
      // Sanity guard: a running-hours meter can never advance MORE than
      // the actual wall-clock time that elapsed between the two
      // readings — that's a hard physical ceiling, not a heuristic. A
      // typo (extra digit, misplaced decimal) on either reading can
      // otherwise produce a wildly inflated "hours run" that then
      // dominates the whole period's total. Negative deltas (meter
      // appearing to go backwards) are equally impossible and cleared
      // the same way.
      if (typeof r.hoursRun === 'number' && next) {
        const elapsedHrs = (new Date(next.timestamp).getTime() - new Date(r.timestamp).getTime()) / 3600000;
        if (r.hoursRun < 0 || (elapsedHrs > 0 && r.hoursRun > elapsedHrs + 0.25)) r.hoursRun = null; // +0.25hr slack for clock/rounding drift
      }
      if (typeof r.kwhGenerated === 'number' && r.kwhGenerated < 0) r.kwhGenerated = null; // a kWh meter can't run backwards either
      // dieselAfter now holds a directly-entered LITRES-topped-up
      // figure (see header comment), not a % gauge reading — no
      // pctToLitres conversion needed, just round it.
      r.dieselTopUpLitres = (r.dieselAfter != null) ? round2(r.dieselAfter) : null;
      // Base consumption from the level delta alone — deliberately NOT
      // clamped to non-negative here, since a real top-up can legitimately
      // make this go negative (see header comment's derivation); only the
      // FINAL total below gets the "can't be negative" guard.
      const baseConsumption = (next && r.dieselBefore != null && next.dieselBefore != null)
        ? pctToLitres(r.dieselBefore - next.dieselBefore) : null;
      r.dieselConsumedLitres = (baseConsumption != null) ? round2(baseConsumption + (r.dieselTopUpLitres || 0)) : null;
      // Consumption can never be negative — diesel doesn't get
      // un-consumed. A negative result here (even after adding back any
      // logged top-up) means the level rose by MORE than the logged
      // top-up accounts for, i.e. an additional top-up happened that
      // wasn't logged. There's no way to recover true consumption for
      // an interval like that, so it's reported as unknown rather than
      // a misleading negative figure — and left out of totals below,
      // instead of silently dragging the period total negative.
      if (typeof r.dieselConsumedLitres === 'number' && r.dieselConsumedLitres < 0) r.dieselConsumedLitres = null;
      r.fuelEfficiency = (typeof r.dieselConsumedLitres === 'number' && r.kwhGenerated) ? Math.round((r.dieselConsumedLitres / r.kwhGenerated) * 1000) / 1000 : null;
    }
    return rows;
  }

  function dgOpsCellHtml(val) {
    if (val === 'CONFIRM') return '<span style="color:#b3261e;font-size:0.75rem;">Confirm formula</span>';
    if (val === null || val === undefined) return '<span class="muted">—</span>';
    return val;
  }

  let dgOpsWeekStart = mondayOfWeek(new Date());
  let dgOpsMonth = (() => { const n = new Date(); return `${n.getFullYear()}-${String(n.getMonth() + 1).padStart(2, '0')}`; })();

  async function renderDgOperationsReport(container, mode) {
    const isWeekly = mode === 'weekly';
    container.innerHTML = `
      <div class="mvoa-row" style="margin-bottom:10px;">
        <button id="hs-back-reports" class="btn-secondary">← Reports</button>
        <strong>🔧 DG ${isWeekly ? 'Operations' : 'Set Operations'} — ${isWeekly ? 'Weekly' : 'Monthly'} Report</strong>
      </div>
      <div class="mvoa-row" style="margin-bottom:12px;gap:8px;">
        ${isWeekly
          ? `<button id="hs-dg-week-prev" class="btn-secondary">← Prev Week</button><span class="muted" id="hs-dg-week-label"></span><button id="hs-dg-week-next" class="btn-secondary">Next Week →</button>`
          : `<label class="muted">Month: <input id="hs-dg-month" type="month" value="${dgOpsMonth}"></label>`}
      </div>
      <div id="hs-dg-ops-body"><p class="muted">Loading…</p></div>
    `;
    container.querySelector('#hs-back-reports').addEventListener('click', () => renderReportsMenu(container));
    if (isWeekly) {
      const updateLabel = () => { container.querySelector('#hs-dg-week-label').textContent = `Week of ${dgOpsWeekStart.toLocaleDateString('en-GB', { day: 'numeric', month: 'short', year: 'numeric' })}`; };
      updateLabel();
      container.querySelector('#hs-dg-week-prev').addEventListener('click', () => { dgOpsWeekStart = new Date(dgOpsWeekStart.getTime() - 7 * 86400000); updateLabel(); loadDgOpsBody(container, mode); });
      container.querySelector('#hs-dg-week-next').addEventListener('click', () => { dgOpsWeekStart = new Date(dgOpsWeekStart.getTime() + 7 * 86400000); updateLabel(); loadDgOpsBody(container, mode); });
    } else {
      container.querySelector('#hs-dg-month').addEventListener('change', (e) => { dgOpsMonth = e.target.value; loadDgOpsBody(container, mode); });
    }
    loadDgOpsBody(container, mode);
  }

  async function loadDgOpsBody(container, mode) {
    const bodyEl = container.querySelector('#hs-dg-ops-body');
    if (!bodyEl) return;
    let rows;
    try {
      rows = await loadDgOperationsData();
    } catch (e) {
      bodyEl.innerHTML = `<p class="error-text">Could not load: ${e.message}</p>`;
      return;
    }
    const isWeekly = mode === 'weekly';
    let dates;
    if (isWeekly) {
      dates = Array.from({ length: 7 }, (_, i) => new Date(dgOpsWeekStart.getTime() + i * 86400000));
    } else {
      const [y, mo] = dgOpsMonth.split('-').map(Number);
      const daysInMonth = new Date(y, mo, 0).getDate();
      dates = Array.from({ length: daysInMonth }, (_, i) => new Date(y, mo - 1, i + 1));
    }
    const shifts = ['1st', '2nd', '3rd'];
    const DIVIDER = 'border-right:2px solid #999;';
    const ROW_H = 'height:30px;vertical-align:middle;';

    const LABEL_W = 130, UNIT_W = 70; // px — explicit widths so the two sticky-left columns can be offset correctly instead of both sitting at left:0 on top of each other
    const headerDateCells = dates.map((d, di) => `<th colspan="3" style="padding:4px 6px;text-align:center;position:sticky;top:0;z-index:3;background:#eef2f6;${di < dates.length - 1 ? DIVIDER : ''}">${d.toLocaleDateString('en-GB', { day: '2-digit', month: 'short' })}</th>`).join('');
    const headerShiftCells = dates.map((d, di) => shifts.map((s, si) => `<th style="padding:4px 6px;font-size:0.72rem;position:sticky;top:32px;z-index:3;background:#eef2f6;${si === shifts.length - 1 && di < dates.length - 1 ? DIVIDER : ''}">Shift ${si + 1}</th>`).join('')).join('');

    function cellFor(d, shiftIdx, field) {
      const shiftKey = shifts[shiftIdx];
      // Bucket by the day the shift STARTED (shiftDayBucket), not the
      // raw timestamp's calendar date — matches the Monthly Matrix
      // report and the Dashboard, so a 3rd-shift reading logged after
      // midnight shows under the same day everywhere in the app.
      // If two submissions land on the same day+shift bucket (a
      // duplicate/retry submission), prefer the most recent one instead
      // of just whichever row happens to come first — otherwise an
      // earlier, less complete submission can silently shadow a later,
      // correct one.
      const matches = rows.filter(rr => shiftDayBucket(rr.timestamp, rr.shift) === d.toDateString() && rr.shift === shiftKey);
      const r = matches.length <= 1 ? matches[0] : matches.reduce((latest, rr) => new Date(rr.timestamp) > new Date(latest.timestamp) ? rr : latest);
      return r ? r[field] : null;
    }
    function metricRow(label, unit, field, totalFn) {
      const cells = dates.map((d, di) => shifts.map((s, si) => {
        const divider = (si === shifts.length - 1 && di < dates.length - 1) ? DIVIDER : '';
        const val = cellFor(d, si, field);
        return `<td style="padding:4px 6px;text-align:center;${ROW_H}${divider}">${dgOpsCellHtml(val)}</td>`;
      }).join('')).join('');
      const total = totalFn();
      return `<tr><td style="padding:4px 6px;font-weight:600;position:sticky;left:0;z-index:1;background:#fff;width:${LABEL_W}px;${ROW_H}">${label}</td><td style="padding:4px 6px;color:var(--muted);position:sticky;left:${LABEL_W}px;z-index:1;background:#fff;width:${UNIT_W}px;${ROW_H}">${unit}</td>${cells}<td style="padding:4px 6px;text-align:center;font-weight:700;${ROW_H}">${total !== null ? total : '—'}</td></tr>`;
    }

    const allRunHours = dates.flatMap((d, di) => shifts.map((s, si) => cellFor(d, si, 'hoursRun'))).filter(v => typeof v === 'number');
    const allKwh = dates.flatMap((d, di) => shifts.map((s, si) => cellFor(d, si, 'kwhGenerated'))).filter(v => typeof v === 'number');
    const allDiesel = dates.flatMap((d, di) => shifts.map((s, si) => cellFor(d, si, 'dieselConsumedLitres'))).filter(v => typeof v === 'number');
    const allTopUp = dates.flatMap((d, di) => shifts.map((s, si) => cellFor(d, si, 'dieselTopUpLitres'))).filter(v => typeof v === 'number');
    const sum = (arr) => arr.length ? Math.round(arr.reduce((a, b) => a + b, 0) * 100) / 100 : null;
    const totalRunHours = sum(allRunHours);
    const totalKwh = sum(allKwh);
    const totalDiesel = sum(allDiesel);
    const totalTopUp = sum(allTopUp);
    // Fuel Efficiency's period total is NOT a straight sum of every
    // shift's efficiency, and NOT a ratio of the period's totals either
    // — per the user: compute one efficiency figure per DAY (that
    // day's diesel consumed ÷ that day's kWh generated, combining its
    // up-to-3 shifts), then average those daily figures over the full
    // period length (÷7 for a week, ÷days-in-month for a month) —
    // divided by the period's day COUNT, not by how many days actually
    // had data.
    const dailyEfficiencies = dates.map(d => {
      const dayDiesel = sum(shifts.map((s, si) => cellFor(d, si, 'dieselConsumedLitres')).filter(v => typeof v === 'number'));
      const dayKwh = sum(shifts.map((s, si) => cellFor(d, si, 'kwhGenerated')).filter(v => typeof v === 'number'));
      return (dayDiesel !== null && dayKwh) ? dayDiesel / dayKwh : null;
    }).filter(v => v !== null);
    const totalEfficiency = dailyEfficiencies.length
      ? Math.round((dailyEfficiencies.reduce((a, b) => a + b, 0) / dates.length) * 1000) / 1000
      : null;

    bodyEl.innerHTML = `
      <div class="card" style="max-width:100%;margin:0;max-height:72vh;overflow:auto;">
        <table class="mvoa-table" style="border-collapse:separate;border-spacing:0;">
          <thead>
            <tr><th rowspan="2" style="position:sticky;top:0;left:0;z-index:4;background:#eef2f6;width:${LABEL_W}px;">&nbsp;</th><th rowspan="2" style="position:sticky;top:0;left:${LABEL_W}px;z-index:4;background:#eef2f6;width:${UNIT_W}px;">Unit</th>${headerDateCells}<th rowspan="2" style="position:sticky;top:0;z-index:3;background:#eef2f6;">Total for ${isWeekly ? 'Week' : 'Month'}</th></tr>
            <tr>${headerShiftCells}</tr>
          </thead>
          <tbody>
            ${metricRow('Run Hours', 'Hr', 'hoursRun', () => totalRunHours)}
            ${metricRow('Unit Generated', 'kWh', 'kwhGenerated', () => totalKwh)}
            ${metricRow('Diesel Consumed', 'litre', 'dieselConsumedLitres', () => totalDiesel)}
            ${metricRow('Diesel Top up', 'litre', 'dieselTopUpLitres', () => totalTopUp)}
            ${metricRow('Fuel Efficiency', 'litre/kWh', 'fuelEfficiency', () => totalEfficiency)}
          </tbody>
        </table>
      </div>
    `;
  }

  // ───────────────────────────────────────────────────────────
  // MONTHLY REPORT — pick a Category, then a Frequency (only the ones
  // that category actually has — e.g. Weekly/Monthly are separate
  // reports from Daily, not combined), then a Month. Shows a full
  // item × date matrix — dates across the top, checklist items down
  // the side (grouped into 1st/2nd/3rd shift sections for shift-based
  // Daily templates, matching what "View Details" shows per round,
  // just laid out across a whole month instead of one round at a time).
  // ───────────────────────────────────────────────────────────
  let monthlyReportCategory = '';
  let monthlyReportTemplateId = '';
  let monthlyReportMonth = ''; // 'YYYY-MM', defaults to current month on first render
  let monthlyReportAssetId = ''; // set only for templates that cover multiple physical
  // units under one checklist (e.g. 18 Distribution Panels, each scanned
  // separately) — '' means the template has no per-asset breakdown at all.
  let monthlyReportPanelGroup = ''; // set only when useGroupedPanelReport(template) —
  // the shared prefix (e.g. "EB Distribution Panel") whose numbered panels
  // (1-8) are shown together as rows in the compact grouped matrix.

  // Same union-of-registered-and-logged approach as the Due Status
  // dashboard's per-asset expansion (see renderDueDashboard above): the
  // pre-registered master list (HSCategoryAssets) so a never-scanned unit
  // still shows up, PLUS any AssetID actually seen in this template's logs
  // (covers a unit scanned before/after being added to — or after being
  // deactivated from — the master list, e.g. a scrapped panel whose
  // history should still be viewable here even though it's now Active=FALSE
  // and therefore absent from categoryAssetsCache).
  function assetOptionsForTemplate(template) {
    if (!template) return [];
    const registeredIds = categoryAssetsCache.filter(a => a.CategoryKey === template.QRTarget).map(a => a.AssetID);
    const loggedIds = [...new Set(logsCache.filter(l => l.TemplateID === template.TemplateID && l.AssetID).map(l => l.AssetID))];
    const assetIds = [...new Set([...registeredIds, ...loggedIds])];
    return assetIds.map(aid => {
      const registered = categoryAssetsCache.find(a => a.CategoryKey === template.QRTarget && a.AssetID === aid);
      const sample = logsCache.find(l => l.TemplateID === template.TemplateID && l.AssetID === aid);
      const label = (registered && registered.AssetLabel) || (sample && sample.AssetName) || aid;
      return { assetId: aid, label };
    }).sort((a, b) => a.label.localeCompare(b.label, undefined, { numeric: true }));
  }
  // True when this category has more than one individually QR-scanned
  // physical unit registered (e.g. 18 Distribution Panels — EB 1-8, DG
  // 1-8), as opposed to a single-instance category (DG Set, WTP Room)
  // where there's only ever one physical thing to scan. Used right after
  // a checklist submission to decide whether it's safe to return to the
  // "choose a checklist" screen still carrying the just-scanned identity
  // forward (fine for a single-instance category — same asset either
  // way), or whether a fresh scan MUST be forced first (multi-asset —
  // see the bug this fixes in submitChecklist below).
  function categoryHasMultipleAssets(qrTarget) {
    return categoryAssetsCache.filter(a => a.CategoryKey === qrTarget).length > 1;
  }
  // Shown right after a multi-asset category's checklist is submitted —
  // bug found in testing: submitChecklist used to call renderScanResult()
  // directly here, which re-showed the "choose a checklist" screen still
  // bound to the JUST-SUBMITTED panel's currentScan (only currentTemplate
  // was cleared, not currentScan). Tapping the same checklist again for
  // the NEXT physical panel silently reused the previous panel's identity
  // — no re-scan prompt, and the new entry would have been logged against
  // the wrong AssetID entirely. This screen forces an explicit fresh scan
  // before any further checklist can be filled for this category.
  function renderScanNextAssetPrompt(container, qrTarget, lastAssetLabel) {
    container.innerHTML = `
      <div class="mvoa-row" style="margin-bottom:10px;">
        <button id="hs-back-home" class="btn-secondary">← Back to Villa Complex Rounds</button>
        <strong>${escapeHtml(categoryLabel(qrTarget))}</strong>
      </div>
      <div class="card" style="max-width:420px;margin:0;">
        <p style="margin:0 0 10px;font-weight:700;color:#1e6b33;">✅ ${lastAssetLabel ? escapeHtml(lastAssetLabel) + ' saved.' : 'Saved.'}</p>
        <p class="muted" style="margin:0 0 12px;">Scan the next ${escapeHtml(categoryLabel(qrTarget))} unit to continue, or go back if you're done.</p>
        <button id="hs-scan-next-btn" class="btn-primary" style="width:100%;">📷 Scan Next</button>
      </div>
    `;
    container.querySelector('#hs-back-home').addEventListener('click', () => renderHome(container));
    container.querySelector('#hs-scan-next-btn').addEventListener('click', () => openQrScanner(container, qrTarget));
  }

  // Groups an asset-per-template list by stripping a trailing number off
  // each label — "EB Distribution Panel 3" groups under "EB Distribution
  // Panel" as panel #3, "DG Distribution Panel 7" groups under "DG
  // Distribution Panel" as panel #7. Any label with no trailing number
  // becomes its own single-panel group (safe fallback for other per-asset
  // categories that don't happen to follow a "<name> <number>" pattern).
  function assetGroupsForTemplate(template) {
    const options = assetOptionsForTemplate(template);
    const groups = new Map();
    options.forEach(o => {
      const m = /^(.*?)\s*(\d+)$/.exec(o.label.trim());
      const groupLabel = m ? m[1].trim() : o.label.trim();
      const num = m ? parseInt(m[2], 10) : 1;
      if (!groups.has(groupLabel)) groups.set(groupLabel, []);
      groups.get(groupLabel).push({ assetId: o.assetId, label: o.label, num });
    });
    return [...groups.entries()]
      .map(([groupLabel, panels]) => ({ groupLabel, panels: panels.sort((a, b) => a.num - b.num) }))
      .sort((a, b) => a.groupLabel.localeCompare(b.groupLabel));
  }
  // Only worth switching to the compact grouped Panel × Day matrix when
  // grouping actually collapses several individually-scanned units under
  // shared prefixes (e.g. 16 Distribution Panels → 2 groups) — otherwise
  // (every asset already its own group) the per-asset dropdown + full
  // item-detail matrix below is still the more useful view.
  function useGroupedPanelReport(template) {
    const groups = assetGroupsForTemplate(template);
    return groups.length > 0 && groups.length < assetOptionsForTemplate(template).length;
  }

  function renderMonthlyReport(container) {
    if (!monthlyReportMonth) {
      const now = new Date();
      monthlyReportMonth = now.getFullYear() + '-' + String(now.getMonth() + 1).padStart(2, '0');
    }
    container.innerHTML = `
      <div class="mvoa-row" style="margin-bottom:10px;">
        <button id="hs-back-reports" class="btn-secondary">← Reports</button>
        <strong>📅 Monthly Report</strong>
      </div>
      <div class="card" style="max-width:600px;margin:0 0 12px 0;">
        <label>Category
          <select id="hs-monthly-category">
            <option value="">— Select —</option>
            ${categoriesCache.map(c => `<option value="${c.CategoryKey}" ${monthlyReportCategory===c.CategoryKey?'selected':''}>${escapeHtml(c.Label)}</option>`).join('')}
          </select>
        </label>
        <label>Checklist
          <select id="hs-monthly-template"><option value="">— Select a category first —</option></select>
        </label>
        <label id="hs-monthly-asset-wrap" class="hidden">Panel / Asset
          <select id="hs-monthly-asset"><option value="">— Select —</option></select>
        </label>
        <label id="hs-monthly-group-wrap" class="hidden">Panel Group
          <select id="hs-monthly-group"><option value="">— Select —</option></select>
        </label>
        <label>Month
          <input type="month" id="hs-monthly-picker" value="${monthlyReportMonth}">
        </label>
      </div>
      <div id="hs-monthly-table"></div>
    `;
    container.querySelector('#hs-back-reports').addEventListener('click', () => renderReportsMenu(container));

    const templateSelect = container.querySelector('#hs-monthly-template');
    const assetWrap = container.querySelector('#hs-monthly-asset-wrap');
    const assetSelect = container.querySelector('#hs-monthly-asset');
    const groupWrap = container.querySelector('#hs-monthly-group-wrap');
    const groupSelect = container.querySelector('#hs-monthly-group');
    function populateTemplateOptions() {
      // CustomScreen templates (In/Out Log) can't show data here at all
      // — see the In/Out Monthly Report. RoundBased templates (Daily
      // Rounds Photos) now have their own dedicated Rounds Monthly
      // Report too, which shows the actual photos this generic matrix
      // can't — so Security's Monthly Report picker now only offers
      // CCTV Working Check.
      const available = templatesCache.filter(t => t.QRTarget === monthlyReportCategory && !t.CustomScreen && t.RoundBased !== 'TRUE' && t.RoundBased !== 'true').sort((a, b) => FREQUENCY_ORDER.indexOf(a.Frequency) - FREQUENCY_ORDER.indexOf(b.Frequency));
      if (!available.length) {
        templateSelect.innerHTML = '<option value="">No templates for this category</option>';
        monthlyReportTemplateId = '';
        return;
      }
      templateSelect.innerHTML = available.map(t => `<option value="${t.TemplateID}" ${monthlyReportTemplateId===t.TemplateID?'selected':''}>${escapeHtml(t.Name)}</option>`).join('');
      if (!available.some(t => t.TemplateID === monthlyReportTemplateId)) monthlyReportTemplateId = available[0].TemplateID;
      templateSelect.value = monthlyReportTemplateId;
    }
    // Templates that cover several physical units under one checklist
    // (e.g. 9 EB + 9 DG Distribution Panels, each scanned separately) get
    // an extra "Panel / Asset" picker so the matrix below can show one
    // specific unit's own history — without this, the matrix has no way
    // to tell which unit's log to show on a day several units were
    // checked, and silently picks whichever happened to be logged last.
    // When the template's assets group into a handful of numbered panels
    // per prefix (Distribution Panels: EB/DG), show the compact "Panel
    // Group" picker instead of a dropdown listing all 16 individual units
    // — otherwise fall back to the original one-unit-at-a-time picker.
    function populatePanelPickers() {
      const template = templateById(monthlyReportTemplateId);
      if (useGroupedPanelReport(template)) {
        assetWrap.classList.add('hidden');
        monthlyReportAssetId = '';
        groupWrap.classList.remove('hidden');
        const groups = assetGroupsForTemplate(template);
        groupSelect.innerHTML = groups.map(g => `<option value="${escapeHtml(g.groupLabel)}" ${monthlyReportPanelGroup===g.groupLabel?'selected':''}>${escapeHtml(g.groupLabel)}</option>`).join('');
        if (!groups.some(g => g.groupLabel === monthlyReportPanelGroup)) monthlyReportPanelGroup = groups[0].groupLabel;
        groupSelect.value = monthlyReportPanelGroup;
        return;
      }
      groupWrap.classList.add('hidden');
      monthlyReportPanelGroup = '';
      const options = assetOptionsForTemplate(template);
      if (!options.length) {
        assetWrap.classList.add('hidden');
        monthlyReportAssetId = '';
        return;
      }
      assetWrap.classList.remove('hidden');
      assetSelect.innerHTML = options.map(o => `<option value="${o.assetId}" ${monthlyReportAssetId===o.assetId?'selected':''}>${escapeHtml(o.label)}</option>`).join('');
      if (!options.some(o => o.assetId === monthlyReportAssetId)) monthlyReportAssetId = options[0].assetId;
      assetSelect.value = monthlyReportAssetId;
    }
    if (monthlyReportCategory) populateTemplateOptions();
    if (monthlyReportTemplateId) populatePanelPickers();

    container.querySelector('#hs-monthly-category').addEventListener('change', (e) => {
      monthlyReportCategory = e.target.value;
      monthlyReportTemplateId = '';
      monthlyReportAssetId = '';
      monthlyReportPanelGroup = '';
      populateTemplateOptions();
      populatePanelPickers();
      renderMonthlyMatrix(container.querySelector('#hs-monthly-table'));
    });
    templateSelect.addEventListener('change', (e) => {
      monthlyReportTemplateId = e.target.value;
      monthlyReportAssetId = '';
      monthlyReportPanelGroup = '';
      populatePanelPickers();
      renderMonthlyMatrix(container.querySelector('#hs-monthly-table'));
    });
    assetSelect.addEventListener('change', (e) => {
      monthlyReportAssetId = e.target.value;
      renderMonthlyMatrix(container.querySelector('#hs-monthly-table'));
    });
    groupSelect.addEventListener('change', (e) => {
      monthlyReportPanelGroup = e.target.value;
      renderMonthlyMatrix(container.querySelector('#hs-monthly-table'));
    });
    container.querySelector('#hs-monthly-picker').addEventListener('change', (e) => {
      monthlyReportMonth = e.target.value;
      renderMonthlyMatrix(container.querySelector('#hs-monthly-table'));
    });
    renderMonthlyMatrix(container.querySelector('#hs-monthly-table'));
  }

  async function renderMonthlyMatrix(tableEl) {
    if (!monthlyReportCategory || !monthlyReportTemplateId) {
      tableEl.innerHTML = '<p class="muted">Choose a category and checklist to see its monthly matrix.</p>';
      return;
    }
    const template = templateById(monthlyReportTemplateId);
    if (!template) {
      tableEl.innerHTML = '<p class="muted">No template found for this category/checklist.</p>';
      return;
    }
    if (useGroupedPanelReport(template)) {
      if (!monthlyReportPanelGroup) {
        tableEl.innerHTML = '<p class="muted">Choose a panel group to see its monthly matrix.</p>';
        return;
      }
      return renderGroupedPanelMatrix(tableEl, template);
    }
    // Templates covering multiple physical units (see assetOptionsForTemplate)
    // require picking one before showing a matrix — otherwise a day with
    // several units checked would only ever show whichever log happened to
    // be most recent, silently hiding every other unit's results.
    const assetOptions = assetOptionsForTemplate(template);
    if (assetOptions.length && !monthlyReportAssetId) {
      tableEl.innerHTML = '<p class="muted">Choose a panel / asset to see its monthly matrix.</p>';
      return;
    }
    const assetLabel = assetOptions.length ? (assetOptions.find(o => o.assetId === monthlyReportAssetId) || {}).label || '' : '';
    tableEl.innerHTML = '<p class="muted">Loading…</p>';
    let results;
    try {
      results = await loadItemResults();
    } catch (e) {
      tableEl.innerHTML = `<p class="error-text">Could not load: ${e.message}</p>`;
      return;
    }

    const [year, month] = monthlyReportMonth.split('-').map(Number); // month is 1-based
    const daysInMonth = new Date(year, month, 0).getDate();
    const isShiftBased = template.ShiftBased === 'TRUE' || template.ShiftBased === 'true';
    const isRoundBased = template.RoundBased === 'TRUE' || template.RoundBased === 'true';
    // Without this, a RoundBased template would fall into the [null]
    // case below and cellFor() would silently grab whichever of
    // Round1/Round2 happened to match first for a given date, hiding
    // the other round's data entirely — Round1/Round2 work as drop-in
    // values everywhere else (cellFor/performedByFor just compare
    // l.Shift === shift generically), so grouping by them here is a
    // one-line fix, not a deeper change.
    // ADDED Sept 2026 — same fix as the shift-picker on the submission
    // screen (see shiftHasApplicableItems): a shift-based template whose
    // items are ALL restricted to one shift (e.g. Swimming Pool Infra —
    // every item is ShiftApplicability='2nd') used to still get a full
    // "1st Shift"/"3rd Shift" section here too, permanently empty since
    // nothing could ever be submitted under those shifts. Only offer a
    // shift section the template actually has at least one item for.
    const shifts = isShiftBased ? ['1st', '2nd', '3rd'].filter(s => shiftHasApplicableItems(template.TemplateID, s)) : isRoundBased ? activeRoundKeys() : [null];
    // "Diesel Level Before/After Top Up" don't belong in this raw
    // per-item grid: "After Top Up" only ever gets a value on the rare
    // shift a top-up actually happens (via the separate Log Diesel
    // Top-Up screen), so it's blank almost every day here; "Before Top
    // Up" is really just the shift-start tank level feeding the Diesel
    // Consumed calculation, not a standalone Pass/Fail-style reading —
    // that computed figure already has its own proper home in the DG
    // Operations (Weekly) report. Showing either raw row here was just
    // confusing, mostly-blank noise.
    const items = itemsCache.filter(i => i.TemplateID === template.TemplateID && !/diesel level (before|after) top up/i.test(i.CheckItem)).sort((a, b) => (parseInt(a.SeqNo, 10) || 0) - (parseInt(b.SeqNo, 10) || 0));
    // Two logs can land on the same day+shift bucket when a technician's
    // checklist got submitted twice for the same shift (e.g. a retry
    // after a network hiccup, or a genuine resubmission). Picking
    // whichever happens to come first in logsCache is arbitrary and can
    // silently hide a later, more complete submission's data — instead,
    // always prefer the MOST RECENT log for a given day+shift, since a
    // later submission is the one meant to stand for that shift.
    // ADDED Dec 2026 — FloorWise templates (e.g. Club House Monthly) write
    // ONE log per floor, all on the same day. The "latest log wins" rule
    // below is right for a retried/resubmitted checklist, but for a
    // FloorWise template it silently hid every floor except whichever was
    // submitted last that day (e.g. only the Terrace showing on a day the
    // whole building was inspected). For these templates the report now
    // looks across ALL of that day's logs, latest first, so each item
    // shows the result from its own floor's log (and a floor submitted
    // twice still shows its most recent submission).
    const isFloorWiseReport = template.FloorWise === 'TRUE' || template.FloorWise === 'true';
    function logsForDayShiftAll(day, shift) {
      const dateStr = new Date(year, month - 1, day).toDateString();
      return logsCache.filter(l => l.TemplateID === template.TemplateID &&
        shiftDayBucket(l.Timestamp, shift) === dateStr &&
        (!shift || l.Shift === shift || (l.Shift === '2nd3rd' && (shift === '2nd' || shift === '3rd'))) &&
        (!monthlyReportAssetId || l.AssetID === monthlyReportAssetId))
        .sort((a, b) => new Date(b.Timestamp) - new Date(a.Timestamp));
    }
    function logForDayShift(day, shift) {
      const dateStr = new Date(year, month - 1, day).toDateString();
      const matches = logsCache.filter(l => l.TemplateID === template.TemplateID &&
        shiftDayBucket(l.Timestamp, shift) === dateStr &&
        (!shift || l.Shift === shift || (l.Shift === '2nd3rd' && (shift === '2nd' || shift === '3rd'))) &&
        // When this template covers multiple physical units, only that
        // one unit's logs count here — otherwise a day several panels
        // were checked would mix results from whichever panel happened
        // to be logged last into what looks like a single day's reading.
        (!monthlyReportAssetId || l.AssetID === monthlyReportAssetId));
      if (!matches.length) return null;
      if (matches.length === 1) return matches[0];
      return matches.reduce((latest, l) => new Date(l.Timestamp) > new Date(latest.Timestamp) ? l : latest);
    }

    function cellFor(itemId, day, shift) {
      let log = logForDayShift(day, shift);
      if (!log) return null;
      let result = results.find(r => r.LogID === log.LogID && r.ItemID === itemId) || null;
      if (!result && isFloorWiseReport) {
        // Not in the day's latest log — look in the day's other floors' logs.
        for (const l of logsForDayShiftAll(day, shift)) {
          const r = results.find(x => x.LogID === l.LogID && x.ItemID === itemId);
          if (r) { log = l; result = r; break; }
        }
      }
      if (!result) return null;
      // Carry the log's Overall Notes along with the result — used by
      // AssetList cells so an empty "nothing to report" entry (e.g. all
      // street lights working) can still show what the technician wrote
      // ("All OK") instead of a bare dash.
      return Object.assign({}, result, { _logNotes: log.Notes || '' });
    }
    // Numeric items store the auto-evaluated Pass/Fail as Result, with
    // the actual entered number embedded in Remarks ("Entered: 87% (fails
    // if below 40%)" or "Recorded: 5.5hrs" for threshold-less fields) —
    // extract that number so the real reading shows in the report, not
    // just a bare Pass/Fail.
    function numericDisplayValue(item, resultObj) {
      const match = (resultObj.Remarks || '').match(/[-\d.]+/);
      if (!match) return resultObj.Result || '';
      // Diesel/Fuel tank-level % readings always display to 2 decimal
      // places — this is still exactly the number the technician typed
      // (parseFloat, not a rounded or re-derived figure), just formatted
      // consistently, so small shift-to-shift differences (e.g. 84 vs
      // 84.37) are visible instead of getting collapsed to whole percent.
      const isDieselLevelPct = item.Unit === '%' && /^fuel level$|diesel level before top up/i.test(item.CheckItem || '');
      if (isDieselLevelPct) {
        const n = parseFloat(match[0]);
        if (!isNaN(n)) return n.toFixed(2) + (item.Unit || '');
      }
      return match[0] + (item.Unit || '');
    }
    function cellHtml(item, resultObj) {
      if (!resultObj) return '<span class="muted">—</span>';
      if (item.InputType === 'Numeric') {
        const hasThreshold = item.FailThreshold !== '' && item.FailThreshold !== undefined;
        const displayVal = numericDisplayValue(item, resultObj);
        const isRecheck = (resultObj.Remarks || '').includes('[RECHECK-CONFIRMED]');
        if (isRecheck) {
          // Confirmed-outlier — deliberately its own amber styling, distinct
          // from both Pass (green) and Fail (red): this value wasn't a
          // functional failure, but the technician had to confirm it past
          // a ±20% plausibility warning, so it still needs a second look.
          return `<span style="white-space:nowrap;font-size:0.72rem;color:#b8860b;font-weight:700;">⚠️ ${escapeHtml(displayVal)}</span>`;
        }
        if (!hasThreshold) return `<span style="white-space:nowrap;font-size:0.72rem;">${escapeHtml(displayVal)}</span>`; // plain data log — no pass/fail meaning, no coloring
        const isFail = resultObj.Result === 'Fail';
        return `<span style="white-space:nowrap;font-size:0.72rem;color:${isFail ? '#b3261e' : 'green'};font-weight:700;">${escapeHtml(displayVal)}</span>`;
      }
      if (item.InputType === 'AssetList') {
        // Each asset code (e.g. "MVOA-EL-SL-001-68") must stay on one line;
        // multiple entries stack as separate lines within the same cell
        // rather than wrapping mid-code.
        const entries = String(resultObj.Result || '').split(';').map(s => s.trim()).filter(Boolean);
        if (!entries.length) {
          // Nothing reported — show the technician's Overall Notes for
          // that shift/day if they wrote one (e.g. "All OK"), so an
          // all-clear day isn't indistinguishable from "not checked".
          const notes = (resultObj._logNotes || '').trim();
          return notes ? `<span class="muted" style="font-size:0.68rem;white-space:normal;">${escapeHtml(notes)}</span>` : '<span class="muted">—</span>';
        }
        return entries.map(e => `<span style="display:block;white-space:normal;word-break:break-all;font-size:0.56rem;line-height:1.25;">${escapeHtml(e)}</span>`).join('');
      }
      if (resultObj.Result === 'Fail' || resultObj.Result === 'Pass') {
        const mark = resultObj.Result === 'Fail'
          ? '<span style="color:#b3261e;font-weight:700;">✕</span>'
          : '<span style="color:green;font-weight:700;">✓</span>';
        // Per-item Remarks — an optional note tied to THIS item/location
        // specifically (distinct from the whole-submission Overall
        // Notes row at the bottom of the matrix), shown right under its
        // own Pass/Fail mark rather than lumped in with every other
        // location's notes.
        const remarks = (resultObj.Remarks || '').trim();
        return remarks ? `${mark}<br><span class="muted" style="font-size:0.65rem;white-space:normal;">${escapeHtml(remarks)}</span>` : mark;
      }
      return escapeHtml(String(resultObj.Result)); // Text/Dropdown
    }
    function cellPdfValue(item, resultObj) {
      if (!resultObj) return '';
      if (item.InputType === 'Numeric') {
        const isRecheck = (resultObj.Remarks || '').includes('[RECHECK-CONFIRMED]');
        return (isRecheck ? '⚠️ RECHECK ' : '') + numericDisplayValue(item, resultObj);
      }
      if (item.InputType === 'AssetList' && !String(resultObj.Result || '').trim()) return resultObj._logNotes || '';
      if (item.InputType === 'PassFail' && (resultObj.Remarks || '').trim()) return `${resultObj.Result || ''} (${resultObj.Remarks.trim()})`;
      return resultObj.Result || '';
    }
    function performedByFor(day, shift) {
      if (isFloorWiseReport) {
        const names = [];
        logsForDayShiftAll(day, shift).forEach(l => { if (l.PerformedBy && !names.includes(l.PerformedBy)) names.push(l.PerformedBy); });
        return names.join(', ');
      }
      const log = logForDayShift(day, shift);
      return log ? log.PerformedBy : '';
    }
    function notesFor(day, shift) {
      if (isFloorWiseReport) {
        // One entry per floor that day, oldest first, labelled by floor.
        return logsForDayShiftAll(day, shift).slice().reverse()
          .filter(l => (l.Notes || '').trim())
          .map(l => `${l.AssetName ? l.AssetName + ': ' : ''}${l.Notes.trim()}`)
          .join(' | ');
      }
      const log = logForDayShift(day, shift);
      return log ? (log.Notes || '') : '';
    }

    const dayHeaders = Array.from({ length: daysInMonth }, (_, i) => i + 1);
    let bodyHtml = '';
    const pdfRows = [];
    const floorNoteEntries = []; // FloorWise only — filled in the loop below
    shifts.forEach(shift => {
      if (shift) {
        // A single colspan cell here used to look right at rest, but a
        // sticky "left" cell whose own width already spans every column
        // combined has nothing distinct to pin against — table cells
        // only reliably stick to the left edge when they occupy ONE
        // column, same as every other row in this table (Item, Performed
        // By, Overall Notes, all render their sticky cell that way). So
        // this splits into the same shape: one real sticky cell sized to
        // the Item column, plus a plain (non-sticky, non-colspan) cell
        // per day just for the continuous highlighted band — the shift
        // label now stays visible while scrolling horizontally exactly
        // like every other row's left column does.
        bodyHtml += `<tr><td style="background:var(--card-bg);font-weight:700;position:sticky;left:0;z-index:1;">${shiftLabel(shift)} Shift</td>${dayHeaders.map(() => `<td style="background:var(--card-bg);"></td>`).join('')}</tr>`;
        const sectionRow = { Item: '— ' + shiftLabel(shift) + ' Shift —' };
        dayHeaders.forEach(d => sectionRow[String(d)] = '');
        pdfRows.push(sectionRow);
      }
      const performedByCells = dayHeaders.map(d => performedByFor(d, shift));
      bodyHtml += `<tr><td style="font-style:italic;white-space:normal;word-wrap:break-word;position:sticky;left:0;z-index:1;background:#fff;">Performed By</td>${performedByCells.map(v => `<td class="muted" style="font-size:0.8rem;word-wrap:break-word;white-space:normal;">${v ? escapeHtml(v) : '—'}</td>`).join('')}</tr>`;
      const performedByRow = { Item: 'Performed By' };
      dayHeaders.forEach((d, i) => performedByRow[String(d)] = performedByCells[i] || '');
      pdfRows.push(performedByRow);

      items.forEach(item => {
        const cells = dayHeaders.map(d => cellFor(item.ItemID, d, shift));
        bodyHtml += `<tr><td style="white-space:normal;word-wrap:break-word;position:sticky;left:0;z-index:1;background:#fff;">${escapeHtml(item.CheckItem)}</td>${cells.map(v => `<td style="word-wrap:break-word;white-space:normal;">${cellHtml(item, v)}</td>`).join('')}</tr>`;
        const pdfRow = { Item: item.CheckItem };
        dayHeaders.forEach((d, i) => pdfRow[String(d)] = cellPdfValue(item, cells[i]));
        pdfRows.push(pdfRow);
      });

      // Overall Notes — free text entered on submission, one per
      // log/day/shift, not tied to any single item. Shown as its own
      // row under every category's matrix here (same lookup shape as
      // Performed By, just reading Notes instead) — previously this
      // only surfaced in Full History's per-entry drill-down.
      // FloorWise templates: several floors' notes per day made this row
      // absurdly tall in a one-day-wide column (and added pages to the
      // PDF). The row now just flags that a day HAS notes (📝); the notes
      // themselves are listed floor by floor under the table instead.
      const notesCells = dayHeaders.map(d => notesFor(d, shift));
      if (isFloorWiseReport) {
        dayHeaders.forEach(d => {
          logsForDayShiftAll(d, shift).slice().reverse().forEach(l => {
            if ((l.Notes || '').trim()) floorNoteEntries.push({ day: d, shift, floor: l.AssetName || '', by: l.PerformedBy || '', text: l.Notes.trim() });
          });
        });
      }
      const noteCellText = (v) => isFloorWiseReport ? (v ? '📝' : '') : v;
      bodyHtml += `<tr><td style="font-style:italic;white-space:normal;word-wrap:break-word;position:sticky;left:0;z-index:1;background:#fff;">Overall Notes${isFloorWiseReport ? ' (see floor notes below)' : ''}</td>${notesCells.map(v => `<td class="muted" style="font-size:0.72rem;word-wrap:break-word;white-space:normal;">${noteCellText(v) ? escapeHtml(noteCellText(v)) : '—'}</td>`).join('')}</tr>`;
      const notesRow = { Item: isFloorWiseReport ? 'Overall Notes (see floor notes below)' : 'Overall Notes' };
      dayHeaders.forEach((d, i) => notesRow[String(d)] = noteCellText(notesCells[i]) || '');
      pdfRows.push(notesRow);
    });

    // Floor notes list (FloorWise only): one line per day + floor, in
    // date order, shown under the matrix and appended to the PDF.
    const monthShort = new Date(year, month - 1, 1).toLocaleDateString('en-GB', { month: 'short' });
    const floorNoteLabel = (e) => `${e.day} ${monthShort}${e.shift ? ' · ' + shiftLabel(e.shift) : ''} — ${e.floor || 'Notes'}`;
    const floorNotesScreenHtml = floorNoteEntries.length ? `
      <div class="card" style="max-width:100%;margin:12px 0 0;">
        <strong>📝 Floor notes</strong>
        ${floorNoteEntries.map(e => `<p style="margin:6px 0 0;font-size:0.85rem;"><strong>${escapeHtml(floorNoteLabel(e))}</strong>${e.by ? ` <span class="muted">(${escapeHtml(e.by)})</span>` : ''}: ${escapeHtml(e.text)}</p>`).join('')}
      </div>` : '';
    const floorNotesPdfHtml = floorNoteEntries.length ? `
      <h2 style="color:#1d4e6b;font-size:1rem;margin:18px 0 6px;">Floor notes</h2>
      ${floorNoteEntries.map(e => `<p style="margin:4px 0;font-size:0.8rem;"><strong>${escapeHtml(floorNoteLabel(e))}</strong>${e.by ? ` (${escapeHtml(e.by)})` : ''}: ${escapeHtml(e.text)}</p>`).join('')}` : '';
    tableEl.innerHTML = `
      <div class="mvoa-row" style="margin-bottom:8px;">
        <p class="muted" style="margin:0;">${escapeHtml(categoryLabel(monthlyReportCategory))} — ${escapeHtml(template.Name)}${assetLabel ? ' — ' + escapeHtml(assetLabel) : ''}</p>
        <button id="hs-monthly-pdf" class="btn-secondary">🖨 Print to PDF</button>
      </div>
      <div class="card" style="max-width:100%;margin:0;max-height:72vh;overflow:auto;-webkit-overflow-scrolling:touch;">
        <table class="mvoa-table" style="table-layout:fixed;border-collapse:separate;border-spacing:0;">
          <thead><tr><th style="width:160px;word-wrap:break-word;position:sticky;top:0;left:0;z-index:4;background:#eef2f6;">Item</th>${dayHeaders.map(d => `<th style="width:100px;word-wrap:break-word;white-space:normal;position:sticky;top:0;z-index:3;background:#eef2f6;">${d}</th>`).join('')}</tr></thead>
          <tbody>${bodyHtml}</tbody>
        </table>
      </div>
      ${floorNotesScreenHtml}
    `;
    tableEl.querySelector('#hs-monthly-pdf').addEventListener('click', () => {
      const pdfColumns = ['Item', ...dayHeaders.map(String)];
      const title = `Monthly Report — ${categoryLabel(monthlyReportCategory)} — ${template.Name}${assetLabel ? ' — ' + assetLabel : ''} — ${monthlyReportMonth}`;
      printTablePdf(title, pdfColumns, pdfRows, floorNotesPdfHtml);
    });
  }

  // ───────────────────────────────────────────────────────────
  // GROUPED PANEL MATRIX — for templates whose assets group into a
  // handful of numbered panels per prefix (Distribution Panels: EB 1-8 /
  // DG 1-8). Rows = panel (with its own due-status shown right under its
  // label, since each panel has its own inspection history and cadence),
  // columns = day of month, cell = a single overall Pass/Fail mark for
  // that panel that day (Fail = any item on that panel's checklist
  // failed) — same P/A-grid shape as the Staff Attendance monthly report,
  // so a whole panel group's month is scannable at a glance instead of
  // needing 8-16 separate dropdown selections.
  // A 📝 mark next to the Pass/Fail flags a submission that has remarks
  // (either the log's Overall Notes, or a per-item Remark) — tapping ANY
  // mark opens the full item-by-item breakdown (with remarks) below the
  // table, so nothing from the original detailed view is actually lost,
  // it's just one tap away instead of always on-screen.
  // ───────────────────────────────────────────────────────────
  async function renderGroupedPanelMatrix(tableEl, template) {
    const group = assetGroupsForTemplate(template).find(g => g.groupLabel === monthlyReportPanelGroup);
    if (!group) {
      tableEl.innerHTML = '<p class="muted">Panel group not found.</p>';
      return;
    }
    tableEl.innerHTML = '<p class="muted">Loading…</p>';
    let results;
    try {
      results = await loadItemResults();
    } catch (e) {
      tableEl.innerHTML = `<p class="error-text">Could not load: ${e.message}</p>`;
      return;
    }

    const [year, month] = monthlyReportMonth.split('-').map(Number); // month is 1-based
    const daysInMonth = new Date(year, month, 0).getDate();
    const dayHeaders = Array.from({ length: daysInMonth }, (_, i) => i + 1);

    // Same "most recent submission wins" rule as logForDayShift above —
    // a duplicate/resubmitted log for the same panel+day shouldn't be
    // picked arbitrarily.
    function logForPanelDay(assetId, day) {
      const dateStr = new Date(year, month - 1, day).toDateString();
      const matches = logsCache.filter(l => l.TemplateID === template.TemplateID && l.AssetID === assetId && new Date(l.Timestamp).toDateString() === dateStr);
      if (!matches.length) return null;
      if (matches.length === 1) return matches[0];
      return matches.reduce((latest, l) => new Date(l.Timestamp) > new Date(latest.Timestamp) ? l : latest);
    }
    function statusFor(assetId, day) {
      const log = logForPanelDay(assetId, day);
      if (!log) return null;
      const itemResults = results.filter(r => r.LogID === log.LogID);
      const fail = itemResults.some(r => r.Result === 'Fail');
      const hasNotes = !!(log.Notes && log.Notes.trim()) || itemResults.some(r => r.Remarks && r.Remarks.trim());
      return { log, itemResults, fail, hasNotes };
    }

    const pdfRows = [];
    const bodyRows = group.panels.map(panel => {
      const due = dueInfo(template, panel.assetId);
      const cells = dayHeaders.map(d => statusFor(panel.assetId, d));
      const rowHtml = `<tr>
        <td style="position:sticky;left:0;z-index:1;background:#fff;white-space:normal;word-wrap:break-word;">
          ${escapeHtml(panel.label)}<br><span class="muted" style="font-size:0.65rem;${due.overdue ? 'color:#b3261e;font-weight:700;' : ''}">${due.overdue ? '⚠️ ' : ''}${escapeHtml(due.text)}</span>
        </td>
        ${cells.map(st => {
          if (!st) return '<td class="muted" style="text-align:center;">—</td>';
          const mark = st.fail ? '<span style="color:#b3261e;font-weight:700;">✕</span>' : '<span style="color:green;font-weight:700;">✓</span>';
          const note = st.hasNotes ? '<span style="font-size:0.6rem;" title="Has remarks">📝</span>' : '';
          return `<td style="text-align:center;"><button class="hs-panel-cell-btn" data-log-id="${escapeHtml(st.log.LogID)}" style="background:none;border:none;cursor:pointer;padding:2px;font:inherit;">${mark}${note}</button></td>`;
        }).join('')}
      </tr>`;
      const pdfRow = { Panel: panel.label + (due.overdue ? ' (Overdue)' : '') };
      dayHeaders.forEach((d, i) => {
        const st = cells[i];
        pdfRow[String(d)] = st ? (st.fail ? 'Fail' : 'Pass') + (st.hasNotes ? ' *' : '') : '';
      });
      pdfRows.push(pdfRow);
      return rowHtml;
    }).join('');

    tableEl.innerHTML = `
      <div class="mvoa-row" style="margin-bottom:8px;">
        <p class="muted" style="margin:0;">${escapeHtml(categoryLabel(monthlyReportCategory))} — ${escapeHtml(template.Name)} — ${escapeHtml(group.groupLabel)}</p>
        <button id="hs-monthly-pdf" class="btn-secondary">🖨 Print to PDF</button>
      </div>
      <p class="muted" style="font-size:0.75rem;margin:0 0 8px;">✓ / ✕ = overall pass/fail for that panel that day &nbsp;·&nbsp; 📝 = has remarks — tap any mark for the full item breakdown &nbsp;·&nbsp; — = not inspected. Due status for each panel is shown under its name.</p>
      <div class="card" style="max-width:100%;margin:0 0 12px;max-height:60vh;overflow:auto;-webkit-overflow-scrolling:touch;">
        <table class="mvoa-table" style="table-layout:fixed;border-collapse:separate;border-spacing:0;">
          <thead><tr>
            <th style="width:170px;word-wrap:break-word;position:sticky;top:0;left:0;z-index:4;background:#eef2f6;">Panel</th>
            ${dayHeaders.map(d => `<th style="width:34px;position:sticky;top:0;z-index:3;background:#eef2f6;">${d}</th>`).join('')}
          </tr></thead>
          <tbody>${bodyRows}</tbody>
        </table>
      </div>
      <div id="hs-panel-detail" class="card hidden" style="max-width:600px;"></div>
    `;

    const detailEl = tableEl.querySelector('#hs-panel-detail');
    tableEl.querySelectorAll('.hs-panel-cell-btn').forEach(btn => {
      btn.addEventListener('click', () => {
        const logId = btn.dataset.logId;
        const log = logsCache.find(l => l.LogID === logId);
        const itemResults = results.filter(r => r.LogID === logId);
        detailEl.classList.remove('hidden');
        detailEl.innerHTML = `
          <div class="mvoa-row"><strong>${escapeHtml((log && (log.AssetName || log.AssetID)) || '')} — ${log ? formatDate(log.Timestamp) : ''}</strong>
            <button id="hs-panel-detail-close" class="btn-secondary" style="font-size:0.75rem;padding:3px 8px;">✕ Close</button>
          </div>
          <p style="margin:6px 0;padding:6px 8px;background:var(--card-bg,#f5f6f8);border-radius:6px;font-size:0.85rem;"><strong>Overall Notes:</strong> ${log && log.Notes && log.Notes.trim() ? escapeHtml(log.Notes) : '<span class="muted">— none entered —</span>'}</p>
          ${itemResults.length ? itemResults.map(r => {
            // allItemsCache (not the Active-only itemsCache) so an item
            // since removed from the checklist (e.g. a deactivated Fuse
            // Melting/Burning check) still shows its real name here
            // instead of a raw ItemID code — this is a historical
            // record of what was actually checked at the time.
            const item = allItemsCache.find(i => i.ItemID === r.ItemID);
            const resultHtml = r.Result === 'Fail' ? '<span style="color:#b3261e;font-weight:700;">✕ Fail</span>'
              : r.Result === 'Pass' ? '<span style="color:green;font-weight:700;">✓ Pass</span>'
              : escapeHtml(r.Result);
            return `<div style="padding:5px 0;border-top:1px solid var(--border);">
              <div class="mvoa-row"><span style="font-size:0.85rem;">${escapeHtml(item ? item.CheckItem : r.ItemID)}</span><span style="font-size:0.85rem;">${resultHtml}</span></div>
              ${r.Remarks ? `<p class="muted" style="font-size:0.78rem;margin:2px 0;">${escapeHtml(r.Remarks)}</p>` : ''}
            </div>`;
          }).join('') : '<p class="muted">No item results found.</p>'}
        `;
        detailEl.querySelector('#hs-panel-detail-close').addEventListener('click', () => {
          detailEl.classList.add('hidden');
          detailEl.innerHTML = '';
        });
        detailEl.scrollIntoView({ behavior: 'smooth', block: 'nearest' });
      });
    });

    tableEl.querySelector('#hs-monthly-pdf').addEventListener('click', () => {
      const pdfColumns = ['Panel', ...dayHeaders.map(String)];
      const title = `Monthly Report — ${categoryLabel(monthlyReportCategory)} — ${template.Name} — ${group.groupLabel} — ${monthlyReportMonth}`;
      printTablePdf(title, pdfColumns, pdfRows);
    });
  }

  // ───────────────────────────────────────────────────────────
  // DUE STATUS DASHBOARD — every template's status at a glance,
  // without needing to scan first. Informational only: tapping a
  // card here does NOT open the entry form, since actual logging is
  // meant to happen at the equipment (verified via QR scan) — this
  // is just for checking what needs attention from anywhere.
  // ───────────────────────────────────────────────────────────
  function renderDueDashboard(container) {
    container.innerHTML = `
      <div class="mvoa-row" style="margin-bottom:10px;">
        <button id="hs-back-home" class="btn-secondary">← Back to Villa Complex Rounds</button>
        <strong>📊 Due Status</strong>
      </div>
      <div class="mvoa-row" style="margin-bottom:10px;">
        <p class="muted" style="margin:0;">Overdue items are listed first. Scan the equipment QR to actually log a checklist.</p>
        <button id="hs-due-pdf" class="btn-secondary">🖨 Print to PDF</button>
      </div>
      <div id="hs-due-groups"></div>
    `;
    container.querySelector('#hs-back-home').addEventListener('click', () => renderHome(container));

    const groupsEl = container.querySelector('#hs-due-groups');
    const user = MVOA.getUser();
    const accessibleTargets = categoriesCache.map(c => c.CategoryKey)
      .filter(target => MVOA.canViewPlantRoundsSection(target, user));
    if (!accessibleTargets.length) {
      groupsEl.innerHTML = '<p class="muted">You don\'t have access to any Plant Rounds categories yet.</p>';
      return;
    }
    const groups = accessibleTargets
      .map(target => {
        const rows = templatesCache
          .filter(t => t.QRTarget === target)
          .flatMap(t => {
            // CustomScreen templates (e.g. In/Out Log) don't write to HSLog
            // at all, so dueInfo() would show "Never logged"/"Due" forever
            // regardless of real activity — same reasoning as the checklist
            // picker screen's identical special-case. Shown as an ongoing
            // log here too, consistent with that screen.
            if (t.CustomScreen) return [{ template: t, due: { overdue: false, text: 'Ongoing log — see In/Out Monthly Report for activity' }, assetLabel: '' }];
            // Per-asset expansion — a template shared by multiple physical
            // units (e.g. 18 Distribution Panels, each scanned separately)
            // shows one row per unit rather than one row for the whole
            // template. Combines the pre-registered master list (HSCategoryAssets,
            // if present — so a never-scanned unit still shows up as overdue)
            // with any AssetID actually seen in the logs (covers a unit
            // scanned before it was added to the master list, if ever).
            const registeredIds = categoryAssetsCache.filter(a => a.CategoryKey === t.QRTarget).map(a => a.AssetID);
            const loggedIds = [...new Set(logsCache.filter(l => l.TemplateID === t.TemplateID && l.AssetID).map(l => l.AssetID))];
            const assetIds = [...new Set([...registeredIds, ...loggedIds])];
            if (!assetIds.length) return [{ template: t, due: dueInfo(t), assetLabel: '' }];
            return assetIds.map(aid => {
              const registered = categoryAssetsCache.find(a => a.CategoryKey === t.QRTarget && a.AssetID === aid);
              const sample = logsCache.find(l => l.TemplateID === t.TemplateID && l.AssetID === aid);
              const label = (registered && registered.AssetLabel) || (sample && sample.AssetName) || aid;
              return { template: t, due: dueInfo(t, aid), assetLabel: label };
            });
          })
          // Only overdue items are shown on this screen now — "Up to date"
          // rows are filtered out entirely rather than just sorted after
          // them, so a category with nothing overdue doesn't show at all.
          .filter(r => r.due.overdue)
          .sort((a, b) => FREQUENCY_ORDER.indexOf(a.template.Frequency) - FREQUENCY_ORDER.indexOf(b.template.Frequency));
        return { target, rows };
      })
      .filter(g => g.rows.length);
    if (!groups.length) {
      groupsEl.innerHTML = '<p class="muted">Nothing overdue right now — everything is up to date.</p>';
      return;
    }
    container.querySelector('#hs-due-pdf').addEventListener('click', () => {
      const pdfRows = [];
      groups.forEach(g => g.rows.forEach(r => pdfRows.push({
        Category: categoryLabel(g.target), Template: r.template.Name + (r.assetLabel ? ` (${r.assetLabel})` : ''), Frequency: FREQUENCY_LABEL[r.template.Frequency],
        Status: r.due.overdue ? 'Due' : 'Up to date', Detail: r.due.text
      })));
      printTablePdf('Due Status', ['Category', 'Template', 'Frequency', 'Status', 'Detail'], pdfRows);
    });

    groupsEl.innerHTML = groups.map(g => `
      <div class="card" style="max-width:600px;margin:0 0 16px 0;">
        <h3 style="margin:0 0 10px;color:var(--mvoa-blue);">${escapeHtml(categoryLabel(g.target))}</h3>
        ${g.rows.map(r => `
          <div class="mvoa-row" style="padding:6px 0;border-bottom:1px solid var(--border);">
            <span>${escapeHtml(r.template.Name)}${r.assetLabel ? `<br><span class="muted" style="font-size:0.75rem;">${escapeHtml(r.assetLabel)}</span>` : ''}</span>
            <span style="text-align:right;">
              ${r.due.overdue ? '<span style="color:#b3261e;font-weight:700;font-size:0.85rem;">⚠️ Due</span>' : '<span class="muted" style="font-size:0.85rem;">Up to date</span>'}
              <br><span class="muted" style="font-size:0.75rem;">${escapeHtml(r.due.text)}</span>
            </span>
          </div>
        `).join('')}
      </div>
    `).join('');
  }

  function templateById(id) { return templatesCache.find(t => t.TemplateID === id); }

  function logCardHtml(l) {
    const t = templateById(l.TemplateID);
    const flagged = l.Status === 'Flagged';
    return `
      <div class="mvoa-list-item" data-log-id="${l.LogID}">
        <div class="mvoa-row">
          <strong>${escapeHtml(t ? categoryLabel(t.QRTarget) + ' — ' + FREQUENCY_LABEL[t.Frequency] : l.TemplateID)}</strong>
          ${flagged ? MVOA.statusBadgeHtml('Critical') : MVOA.statusBadgeHtml('Approved')}
        </div>
        <p class="muted" style="margin:4px 0;font-size:0.8rem;">By ${escapeHtml(l.PerformedBy)} · ${formatDate(l.Timestamp)}${l.Shift ? ' · Shift: ' + shiftLabel(l.Shift) : ''}</p>
        ${l.Notes ? `<p class="muted" style="margin:4px 0;font-size:0.85rem;">${escapeHtml(l.Notes)}</p>` : ''}
        <button class="hs-logcard-toggle btn-secondary" data-log-id="${l.LogID}" style="font-size:0.8rem;padding:4px 10px;margin-top:4px;">▸ View Details</button>
        <div class="hs-logcard-details hidden" data-log-id="${l.LogID}"></div>
      </div>
    `;
  }

  async function renderLogDetails(detailsEl, logId) {
    detailsEl.innerHTML = '<p class="muted" style="font-size:0.8rem;padding-top:6px;">Loading…</p>';
    let results;
    try {
      results = await loadItemResults();
    } catch (e) {
      detailsEl.innerHTML = `<p class="error-text">Could not load: ${e.message}</p>`;
      return;
    }
    const rows = results.filter(r => r.LogID === logId);
    detailsEl.innerHTML = rows.length ? rows.map(r => {
      const item = allItemsCache.find(i => i.ItemID === r.ItemID); // allItemsCache, not the
      // Active-only itemsCache — a since-deactivated item still shows its
      // real name in old submissions instead of a raw ItemID code.
      const resultHtml = r.Result === 'Fail' ? '<span style="color:#b3261e;font-weight:700;">✕ Fail</span>'
        : r.Result === 'Pass' ? '<span style="color:green;font-weight:700;">✓ Pass</span>'
        : escapeHtml(r.Result);
      return `
        <div style="padding:5px 0;border-top:1px solid var(--border);">
          <div class="mvoa-row"><span style="font-size:0.9rem;">${escapeHtml(item ? item.CheckItem : r.ItemID)}</span><span style="font-size:0.85rem;">${resultHtml}</span></div>
          ${r.Remarks ? `<p class="muted" style="font-size:0.8rem;margin:2px 0;">${escapeHtml(r.Remarks)}</p>` : ''}
        </div>
      `;
    }).join('') : '<p class="muted" style="font-size:0.8rem;padding-top:6px;">No item results found for this round.</p>';
  }

  function wireLogCardDrilldowns(scope) {
    scope.querySelectorAll('.hs-logcard-toggle').forEach(btn => {
      btn.addEventListener('click', () => {
        const logId = btn.dataset.logId;
        const details = scope.querySelector(`.hs-logcard-details[data-log-id="${logId}"]`);
        const isHidden = details.classList.contains('hidden');
        if (!isHidden) { details.classList.add('hidden'); btn.textContent = '▸ View Details'; return; }
        details.classList.remove('hidden');
        btn.textContent = '▾ Hide Details';
        renderLogDetails(details, logId);
      });
    });
  }

  function shiftLabel(s) {
    if (s === '2nd3rd') return '2nd & 3rd'; // kept for reading old log entries only — no longer written
    const win = roundWindowsCache.find(r => r.RoundKey === s);
    if (win) return `${win.Label || s} (${roundWindowLabel(s)})`;
    return s;
  }

  // ───────────────────────────────────────────────────────────
  // QR SCANNER — same jsQR-based approach as Daily Ops, decoded via
  // the shared MVOA.parseAssetQR(). The category is looked up from
  // HSCategories.QRMatchKeyword (case-insensitive substring match
  // against the scanned Category/AssetName/AssetID) — adding a new
  // category is a pure data change, no code change needed. Returns
  // null if nothing matches, rather than guessing a default — an
  // unrecognized scan should say so, not silently open the wrong
  // equipment's checklist.
  // ───────────────────────────────────────────────────────────
  function inferQrTarget(parsed) {
    const haystack = ((parsed.category || '') + ' ' + (parsed.assetName || '') + ' ' + (parsed.assetId || '')).toLowerCase();
    const match = categoriesCache.find(c => c.QRMatchKeyword && haystack.indexOf(c.QRMatchKeyword.toLowerCase()) !== -1);
    return match ? match.CategoryKey : null;
  }

  // Standalone scanner used only by AssetList entries to grab a single
  // asset ID (e.g. a specific street light's QR) — unlike openQrScanner,
  // this doesn't try to match against any category, it just returns
  // whatever asset ID was scanned (or null if cancelled).
  function scanAssetIdOnly() {
    return new Promise((resolve) => {
      const modal = document.createElement('div');
      modal.className = 'ops-qr-modal';
      modal.innerHTML = `
        <div class="ops-qr-box">
          <video id="hs-al-qr-video" autoplay playsinline muted></video>
          <canvas id="hs-al-qr-canvas" style="display:none;"></canvas>
          <p class="muted" id="hs-al-qr-status">Point camera at the light's QR label…</p>
          <button id="hs-al-qr-cancel" class="btn-secondary">Cancel</button>
        </div>
      `;
      document.body.appendChild(modal);
      const video = modal.querySelector('#hs-al-qr-video');
      const canvas = modal.querySelector('#hs-al-qr-canvas');
      const statusEl = modal.querySelector('#hs-al-qr-status');
      let stream, raf;
      function stop(result) {
        if (raf) cancelAnimationFrame(raf);
        if (stream) stream.getTracks().forEach(t => t.stop());
        modal.remove();
        resolve(result);
      }
      modal.querySelector('#hs-al-qr-cancel').addEventListener('click', () => stop(null));
      navigator.mediaDevices.getUserMedia({ video: { facingMode: 'environment' } })
        .then(s => { stream = s; video.srcObject = s; tick(); })
        .catch(e => { statusEl.textContent = 'Camera access failed: ' + e.message; });
      function tick() {
        if (video.readyState === video.HAVE_ENOUGH_DATA) {
          canvas.width = video.videoWidth;
          canvas.height = video.videoHeight;
          const ctx = canvas.getContext('2d');
          ctx.drawImage(video, 0, 0, canvas.width, canvas.height);
          const img = ctx.getImageData(0, 0, canvas.width, canvas.height);
          const code = typeof jsQR === 'function' ? jsQR(img.data, img.width, img.height) : null;
          if (code) {
            const parsed = MVOA.parseAssetQR(code.data);
            if (parsed && parsed.assetId) { stop(parsed.assetId); return; }
            statusEl.innerHTML = `Scanned, but not a recognised MVOA format.<br>Keep trying or cancel.`;
          }
        }
        raf = requestAnimationFrame(tick);
      }
    });
  }

  function openQrScanner(container, expectedCategory) {
    const modal = document.createElement('div');
    modal.className = 'ops-qr-modal';
    const expectedLabel = expectedCategory ? categoryLabel(expectedCategory) : null;
    modal.innerHTML = `
      <div class="ops-qr-box">
        <video id="hs-qr-video" autoplay playsinline muted></video>
        <canvas id="hs-qr-canvas" style="display:none;"></canvas>
        <p class="muted" id="hs-qr-status">${expectedLabel ? `Point camera at the ${escapeHtml(expectedLabel)} QR label…` : 'Point camera at the equipment QR label…'}</p>
        <button id="hs-qr-cancel" class="btn-secondary">Cancel</button>
      </div>
    `;
    document.body.appendChild(modal);

    const video = modal.querySelector('#hs-qr-video');
    const canvas = modal.querySelector('#hs-qr-canvas');
    const statusEl = modal.querySelector('#hs-qr-status');
    let stream, raf;

    function stop() {
      if (raf) cancelAnimationFrame(raf);
      if (stream) stream.getTracks().forEach(t => t.stop());
      modal.remove();
    }
    modal.querySelector('#hs-qr-cancel').addEventListener('click', stop);

    navigator.mediaDevices.getUserMedia({ video: { facingMode: 'environment' } })
      .then(s => { stream = s; video.srcObject = s; tick(); })
      .catch(e => { statusEl.textContent = 'Camera access failed: ' + e.message; });

    function tick() {
      if (video.readyState === video.HAVE_ENOUGH_DATA) {
        canvas.width = video.videoWidth;
        canvas.height = video.videoHeight;
        const ctx = canvas.getContext('2d');
        ctx.drawImage(video, 0, 0, canvas.width, canvas.height);
        const img = ctx.getImageData(0, 0, canvas.width, canvas.height);
        const code = typeof jsQR === 'function' ? jsQR(img.data, img.width, img.height) : null;
        if (code) {
          const parsed = MVOA.parseAssetQR(code.data);
          if (parsed) {
            const qrTarget = inferQrTarget(parsed);
            if (!qrTarget) {
              statusEl.innerHTML = `Scanned "${escapeHtml(parsed.assetName || parsed.assetId)}", but it's not set up for Plant Rounds yet.<br>Keep trying a different label or cancel.`;
            } else if (expectedCategory && qrTarget !== expectedCategory) {
              statusEl.innerHTML = `This is the <strong>${escapeHtml(categoryLabel(qrTarget))}</strong> label, but you selected <strong>${escapeHtml(expectedLabel)}</strong>.<br>Scan the ${escapeHtml(expectedLabel)} label instead, or cancel and pick the right tab.`;
            } else {
              currentScan = Object.assign({}, parsed, { qrTarget });
              stop();
              renderScanResult(container);
              return;
            }
          } else {
            statusEl.innerHTML = `Scanned, but not a recognised MVOA format.<br><span style="font-size:0.75rem;word-break:break-all;">Raw: ${escapeHtml(code.data)}</span><br>Keep trying or cancel.`;
          }
        }
      }
      raf = requestAnimationFrame(tick);
    }
  }

  // ───────────────────────────────────────────────────────────
  // SCAN RESULT — shows the 4 frequency templates for whichever
  // equipment was scanned, each with a due/last-completed indicator.
  //
  // Due logic is calendar-anchored, not a simple day-count:
  //   Daily    — due if nothing logged yet today.
  //   Weekly   — done every Monday; shows overdue from Tuesday onward
  //              if that week's Monday has no log yet.
  //   Monthly  — done in the last week of the month; overdue starts
  //              showing from the 1st week of the FOLLOWING month if
  //              that window closed with nothing logged. While still
  //              inside the current month's own last week, it shows
  //              as "Due this week" rather than overdue — there's
  //              still time left in the window.
  //   BiMonthly— same shape as Monthly, but the cycle only lands on
  //              odd months starting from July (Jul/Sep/Nov/Jan/Mar/May),
  //              matching the AMC vendor's actual visit schedule.
  // ───────────────────────────────────────────────────────────
  function daysInMonth(y, m0) { return new Date(y, m0 + 1, 0).getDate(); }
  function lastWeekStart(y, m0) { return new Date(y, m0, daysInMonth(y, m0) - 6, 0, 0, 0, 0); }
  function isCycleMonth(m0, interval, anchor0) {
    const diff = m0 - anchor0;
    return (((diff % interval) + interval) % interval) === 0;
  }
  // Walks back from now to find the most recent cycle-month whose
  // last-week window has started (interval=1 for Monthly, every month
  // qualifies; interval=2/anchor0=6(July) for BiMonthly, only
  // odd months qualify).
  function currentOrLastCycleWindow(now, interval, anchor0) {
    let y = now.getFullYear(), m0 = now.getMonth();
    for (let i = 0; i < interval * 14; i++) {
      if (isCycleMonth(m0, interval, anchor0)) {
        const lw = lastWeekStart(y, m0);
        if (lw <= now) return { start: lw, isCurrentMonth: (y === now.getFullYear() && m0 === now.getMonth()) };
      }
      m0--; if (m0 < 0) { m0 = 11; y--; }
    }
    return null;
  }
  function mostRecentMonday(now) {
    const d = new Date(now);
    const day = d.getDay(); // 0=Sun..6=Sat
    d.setDate(d.getDate() - (day === 0 ? 6 : day - 1));
    d.setHours(0, 0, 0, 0);
    return d;
  }
  function lastLogForTemplate(templateId, assetId) {
    const matches = logsCache.filter(l => l.TemplateID === templateId && (!assetId || l.AssetID === assetId)).sort((a, b) => (b.Timestamp || '').localeCompare(a.Timestamp || ''));
    return matches[0] || null;
  }
  function hasLogSince(templateId, sinceDate, assetId) {
    return logsCache.some(l => l.TemplateID === templateId && (!assetId || l.AssetID === assetId) && new Date(l.Timestamp) >= sinceDate);
  }

  function dueInfo(template, assetId) {
    const last = lastLogForTemplate(template.TemplateID, assetId);
    const lastText = last ? `Last: ${formatDate(last.Timestamp)}` : 'Never logged';
    const now = new Date();

    // cycleKey is a stable per-due-window identifier (added alongside
    // text/overdue, non-breaking for existing callers that only read
    // those two) — used by evaluateAllOverdueChecklists() to dedupe
    // auto-created tasks: one per template+asset+cycle, not one per
    // check run. A new cycle (new day/week/month window) naturally
    // gets a new key, so it can flag again once genuinely overdue in
    // that new window.
    if (template.Frequency === 'Daily') {
      // Bug found in testing: this used to mark a Daily item overdue the
      // INSTANT a new day began and it hadn't been logged yet — e.g. a
      // ticket fired at 00:25 for a check whose day had barely started,
      // with 23+ hours still left to log it. Weekly/Monthly below both
      // give their current window's FULL duration before flagging
      // overdue (Weekly isn't overdue on Monday itself; Monthly isn't
      // overdue until its window closes) — Daily needs the same "full
      // current cycle" grace, just sized to one day instead of a week
      // or a window.
      const doneToday = last && new Date(last.Timestamp).toDateString() === now.toDateString();
      if (doneToday) return { text: lastText, overdue: false, cycleKey: isoDate(now), done: true };
      const yesterday = new Date(now); yesterday.setDate(yesterday.getDate() - 1);
      const doneYesterday = last && new Date(last.Timestamp).toDateString() === yesterday.toDateString();
      if (doneYesterday) {
        // Yesterday's occurrence was completed; today's just hasn't
        // happened YET — today isn't over. Not overdue.
        return { text: 'Due today', overdue: false, cycleKey: isoDate(now), done: false };
      }
      // Neither today nor yesterday was logged — at least one full day
      // was missed outright. cycleKey is keyed to the missed day
      // (yesterday), not today, so each newly-missed day gets its own
      // dedupe key/ticket instead of today's still-in-progress cycle
      // silently absorbing an older miss.
      return { text: lastText, overdue: true, cycleKey: isoDate(yesterday), done: false };
    }

    if (template.Frequency === 'Weekly') {
      const monday = mostRecentMonday(now);
      const done = hasLogSince(template.TemplateID, monday, assetId);
      if (done) return { text: lastText, overdue: false, cycleKey: isoDate(monday), done: true };
      const isMonday = now.getDay() === 1;
      return isMonday ? { text: 'Due today (Monday)', overdue: false, cycleKey: isoDate(monday), done: false } : { text: `Not done since ${formatDate(monday)}`, overdue: true, cycleKey: isoDate(monday), done: false };
    }

    // SixMonthly (ADDED Nov 2026) — done once every 6 months, inside the
    // template's WindowStartDay–WindowEndDay days of the month (e.g. 8–14;
    // if no window is set, the last 7 days of the month). The cycle is
    // counted FROM THE LAST LOG rather than from a fixed calendar month:
    // the next one falls due in the month 6 months after the month it was
    // last logged, so it stays correct whichever month it first got done
    // in. Before that month it shows as up to date (with the next due
    // month); inside the due month's window it shows "Due this week";
    // after the window closes (or any later month) it is overdue. Never
    // logged = treated as due in the current month's window.
    if (template.Frequency === 'SixMonthly') {
      const winStart = parseInt(template.WindowStartDay, 10);
      const winEnd = parseInt(template.WindowEndDay, 10);
      const MON = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
      const nowIdx = now.getFullYear() * 12 + now.getMonth();
      let dueIdx = nowIdx;
      if (last) {
        const ld = new Date(last.Timestamp);
        if (!isNaN(ld)) dueIdx = ld.getFullYear() * 12 + ld.getMonth() + 6;
      }
      const dy = Math.floor(dueIdx / 12), dm0 = dueIdx % 12;
      const dim = daysInMonth(dy, dm0);
      const wS = (winStart && winEnd) ? Math.min(winStart, dim) : dim - 6;
      const wE = (winStart && winEnd) ? Math.min(winEnd, dim) : dim;
      const windowStart = new Date(dy, dm0, wS); windowStart.setHours(0, 0, 0, 0);
      const windowEnd = new Date(dy, dm0, wE); windowEnd.setHours(23, 59, 59, 999);
      const windowText = (winStart && winEnd) ? `days ${winStart}-${winEnd} of month` : 'last week of the month';
      if (nowIdx < dueIdx) return { text: `${lastText} · Next due ${MON[dm0]} ${dy}`, overdue: false, cycleKey: isoDate(windowStart), done: true };
      if (now <= windowEnd) return { text: `Due this week (${windowText})`, overdue: false, cycleKey: isoDate(windowStart), done: false };
      return { text: `Overdue since ${formatDate(new Date(dy, dm0, wE + 1))}`, overdue: true, cycleKey: isoDate(windowStart), done: false };
    }

    // Fixed day-of-month window (WindowStartDay/WindowEndDay set on the
    // template) — a generic replacement for the one-off "first week of
    // month" rule: any day range works (Club House: 1–7, this batch:
    // 8–14, etc.) via pure data, no code change per new window shape.
    // Only applies to Monthly; a fresh window starts the moment a new
    // month begins, no need to look back at a previous month at all.
    const winStart = parseInt(template.WindowStartDay, 10);
    const winEnd = parseInt(template.WindowEndDay, 10);
    if (template.Frequency === 'Monthly' && winStart && winEnd) {
      const y = now.getFullYear(), m0 = now.getMonth();
      const windowStart = new Date(y, m0, winStart); windowStart.setHours(0, 0, 0, 0);
      const windowEnd = new Date(y, m0, winEnd); windowEnd.setHours(23, 59, 59, 999);
      const monthStart = new Date(y, m0, 1); monthStart.setHours(0, 0, 0, 0);
      const done = hasLogSince(template.TemplateID, monthStart, assetId);
      if (done) return { text: lastText, overdue: false, cycleKey: isoDate(windowStart), done: true };
      if (now <= windowEnd) return { text: `Due this week (days ${winStart}-${winEnd} of month)`, overdue: false, cycleKey: isoDate(windowStart), done: false };
      return { text: `Overdue since ${formatDate(new Date(y, m0, winEnd + 1))}`, overdue: true, cycleKey: isoDate(windowStart), done: false };
    }

    // Monthly and BiMonthly share the same "last week of a cycle month" shape
    const interval = template.Frequency === 'BiMonthly' ? 2 : 1;
    const anchor0 = 6; // July, 0-based — only relevant when interval=2
    const win = currentOrLastCycleWindow(now, interval, anchor0);
    if (!win) return { text: lastText, overdue: true, cycleKey: isoDate(now), done: false };
    const done = hasLogSince(template.TemplateID, win.start, assetId);
    if (done) return { text: lastText, overdue: false, cycleKey: isoDate(win.start), done: true };
    if (win.isCurrentMonth) return { text: 'Due this week', overdue: false, cycleKey: isoDate(win.start), done: false };
    return { text: `Overdue since ${formatDate(win.start)}`, overdue: true, cycleKey: isoDate(win.start), done: false };
  }

  // ───────────────────────────────────────────────────────────
  // SYSTEM-WIDE OVERDUE CHECK — generalizes the two passive "flag it
  // as an auto-task" checks that used to only run for whichever single
  // category a user happened to scan (evaluateMissedRounds) or open
  // (evaluateWeeklyItemCompliance), to run across EVERY Plant Rounds
  // category instead. Both pieces below are triggered from renderHome()
  // — i.e. every time anyone opens the Villa Complex Rounds home
  // screen — so a missed DG Set/Housekeeping/etc. round now gets
  // auto-flagged the same way Security's rounds already were, not just
  // whichever category someone happens to visit. Both are best-effort
  // and non-blocking: errors are swallowed, never block rendering.
  // ───────────────────────────────────────────────────────────
  // ADDED Nov 2026 — every Plant Rounds ticket is now created ONE AT A TIME.
  // Several passive checks (missed rounds, overdue checklists, weekly items,
  // shortfalls) can fire together when the home screen opens, and each used
  // to call MVOA.createOpsTask() independently: two of them read the sheet at
  // the same instant, both picked the same next TaskID, and two different
  // tickets ended up sharing one ID (e.g. TASK-0459 on two rows) — after
  // which Daily Operations could only ever act on the first of the pair.
  // Queuing the calls makes each one see the previous ticket already saved.
  let opsTaskCreateChain = Promise.resolve();
  function createOpsTaskSerial(args) {
    const run = opsTaskCreateChain.then(() => MVOA.createOpsTask(args));
    opsTaskCreateChain = run.catch(() => {});
    return run;
  }

  async function evaluateAllMissedRounds() {
    // Round-window-based templates (Security's QR-scan rounds, and any
    // other category set up the same way) — reuses evaluateMissedRounds()
    // completely as-is, just calling it for every RoundBased category's
    // QRTarget instead of only the one just scanned.
    const targets = [...new Set(
      templatesCache.filter(t => t.RoundBased === 'TRUE' || t.RoundBased === 'true').map(t => t.QRTarget)
    )];
    for (const target of targets) {
      try { await evaluateMissedRounds(target); } catch (e) { /* best-effort */ }
    }
  }

  async function evaluateAllOverdueChecklists() {
    await runOnceAtATime('overdueChecklists', evaluateAllOverdueChecklistsImpl);
  }
  async function evaluateAllOverdueChecklistsImpl() {
    // Frequency-based templates (Daily/Weekly/Monthly/BiMonthly, NOT
    // round-window-based — those are handled by evaluateAllMissedRounds
    // above, and CustomScreen templates like the In/Out Log don't have
    // a due concept at all) — same per-asset expansion renderDueDashboard()
    // already uses, but instead of just displaying overdue ones, this
    // creates a real OpsTask for each, deduped by title so re-running
    // this on every home-screen visit doesn't create duplicates.
    let existingTitles;
    try {
      const opsTaskRows = await MVOA.sheetsRead(MVOA.TABS.opsTasks);
      existingTitles = new Set(opsTaskRows.slice(1).map(r => r[OPS_TASK_COL_IDX.Title] || ''));
    } catch (e) {
      return; // best-effort — retries next time this screen opens
    }

    const candidates = [];
    categoriesCache.forEach(cat => {
      templatesCache
        .filter(t => t.QRTarget === cat.CategoryKey && !t.CustomScreen && t.RoundBased !== 'TRUE' && t.RoundBased !== 'true')
        .forEach(t => {
          const registeredIds = categoryAssetsCache.filter(a => a.CategoryKey === t.QRTarget).map(a => a.AssetID);
          const loggedIds = [...new Set(logsCache.filter(l => l.TemplateID === t.TemplateID && l.AssetID).map(l => l.AssetID))];
          const assetIds = [...new Set([...registeredIds, ...loggedIds])];
          if (!assetIds.length) {
            candidates.push({ template: t, due: dueInfo(t), assetLabel: '' });
          } else {
            assetIds.forEach(aid => {
              const registered = categoryAssetsCache.find(a => a.CategoryKey === t.QRTarget && a.AssetID === aid);
              const sample = logsCache.find(l => l.TemplateID === t.TemplateID && l.AssetID === aid);
              const label = (registered && registered.AssetLabel) || (sample && sample.AssetName) || aid;
              candidates.push({ template: t, due: dueInfo(t, aid), assetLabel: label });
            });
          }
        });
    });

    // Everything up to the trailing "(<cycleKey>)" is stable for a given
    // template+asset — the cycleKey itself changes cycle to cycle, so
    // matching on this prefix (rather than the full title) is what lets
    // the close pass below find a ticket raised for an OLDER cycle even
    // though "now" has since moved on to a newer one.
    function overdueTitlePrefix(c) {
      return `Plant Rounds: ${c.template.Name}${c.assetLabel ? ` (${c.assetLabel})` : ''} not performed — ${categoryLabel(c.template.QRTarget)} (`;
    }

    for (const c of candidates.filter(c => c.due.overdue)) {
      const title = overdueTitlePrefix(c) + `${c.due.cycleKey})`;
      if (existingTitles.has(title)) continue;
      try {
        await createOpsTaskSerial({
          categoryName: effectiveFailTaskCategory(c.template, c.template.QRTarget),
          title,
          description: `${c.template.Name}${c.assetLabel ? ` (${c.assetLabel})` : ''} was due and has not been logged. ${c.due.text}.`,
          assigneeTitle: 'Facility Manager',
          priority: 'High',
          createdBy: 'System (Plant Rounds — overdue checklist check)'
        });
        existingTitles.add(title);
      } catch (e) {
        // best-effort — retries next time this screen opens
      }
    }

    // AUTO-CLOSE — for every template+asset that is NOT (or no longer)
    // overdue, close any open ticket that was raised for an earlier
    // cycle of the SAME template+asset. This is what lets a technician
    // actually logging the checklist resolve its own overdue ticket,
    // instead of it sitting open forever until a human notices and
    // closes it by hand. Batched into one autoCloseOpsTasks call (one
    // OpsTasks read total) rather than one call per candidate.
    const closeRules = candidates.filter(c => !c.due.overdue).map(c => {
      const prefix = overdueTitlePrefix(c);
      const label = `${c.template.Name}${c.assetLabel ? ` (${c.assetLabel})` : ''}`;
      return { matches: title => title.indexOf(prefix) === 0, note: `${label} has since been logged — now shows "${c.due.text}".` };
    });
    if (closeRules.length) {
      try { await MVOA.autoCloseOpsTasks(closeRules); } catch (e) { /* best-effort — retries next sweep */ }
    }
  }

  function frequencyRuleText(template) {
    if (template.Frequency === 'Weekly') return 'Due every Monday';
    const winStart = parseInt(template.WindowStartDay, 10);
    const winEnd = parseInt(template.WindowEndDay, 10);
    if (template.Frequency === 'Monthly' && winStart && winEnd) return `Due days ${winStart}-${winEnd} of the month`;
    if (template.Frequency === 'Monthly') return 'Due last week of the month';
    if (template.Frequency === 'SixMonthly') return winStart && winEnd ? `Due days ${winStart}-${winEnd}, every 6 months` : 'Due last week, every 6 months';
    if (template.Frequency === 'BiMonthly') return 'Due last week of Jul / Sep / Nov / Jan / Mar / May';
    return ''; // Daily has no interval to state — it's due every day
  }
  // For Daily templates specifically, frequencyRuleText has nothing to
  // say — but the real schedule often lives at the ITEM level
  // (DayApplicability), e.g. Club House 2nd Floor's items are all
  // Mon/Wed/Fri, 3rd Floor's are Wed-only. Summarizes across the
  // template's items so the choose-checklist screen shows something
  // meaningful instead of going blank for every Daily template.
  function templateScheduleLabel(template) {
    const its = itemsCache.filter(i => i.TemplateID === template.TemplateID);
    if (!its.length) return '';
    const labels = [];
    const seen = new Set();
    its.forEach(i => {
      const label = i.DayApplicability === 'WeeklyOnce' ? 'Weekly (any day)'
        : i.DayApplicability ? i.DayApplicability.split(',').join('/')
        : 'Daily';
      if (!seen.has(label)) { seen.add(label); labels.push(label); }
    });
    return labels.join(' + ');
  }

  function renderScanResult(container) {
    const user = MVOA.getUser();
    const canView = MVOA.canViewPlantRoundsSection(currentScan.qrTarget, user);
    const canEdit = MVOA.canEditPlantRoundsSection(currentScan.qrTarget, user);

    if (!canView) {
      container.innerHTML = `
        <div class="mvoa-row" style="margin-bottom:10px;">
          <button id="hs-back-home" class="btn-secondary">← Back to Villa Complex Rounds</button>
          <strong>${escapeHtml(categoryLabel(currentScan.qrTarget))}</strong>
        </div>
        <p class="muted">You don't have access to ${escapeHtml(categoryLabel(currentScan.qrTarget))}.</p>
      `;
      container.querySelector('#hs-back-home').addEventListener('click', () => renderHome(container));
      return;
    }

    // Passive check for this category's WeeklyOnce items — not awaited,
    // runs in the background whenever someone opens this category, never
    // blocks rendering the screen itself. Creating a NEW shortfall
    // ticket only happens on Sunday (the day-gate lives inside the impl
    // now, alongside the auto-close logic) — but auto-closing an
    // already-open one runs every day, so opening this category on any
    // day of the week can resolve last Sunday's ticket the moment the
    // item actually gets logged.
    evaluateWeeklyItemCompliance(currentScan.qrTarget);
    // Same passive, non-blocking treatment for rounds that were never
    // logged at all once their window closed.
    evaluateMissedRounds(currentScan.qrTarget);

    const targetTemplates = templatesCache
      .filter(t => t.QRTarget === currentScan.qrTarget)
      .sort((a, b) => FREQUENCY_ORDER.indexOf(a.Frequency) - FREQUENCY_ORDER.indexOf(b.Frequency));

    const cat = categoryByKey(currentScan.qrTarget);
    const layoutImageHtml = cat && cat.LayoutImage
      ? `<img src="${escapeHtml(cat.LayoutImage)}" alt="${escapeHtml(cat.Label)} layout" style="width:100%;max-width:900px;border-radius:8px;margin-bottom:12px;display:block;">`
      : '';

    container.innerHTML = `
      <div class="mvoa-row" style="margin-bottom:10px;">
        <button id="hs-back-home" class="btn-secondary">← Back to Villa Complex Rounds</button>
        <strong>${escapeHtml(categoryLabel(currentScan.qrTarget))}${currentScan.assetName ? ' — ' + escapeHtml(currentScan.assetName) : ''}</strong>
      </div>
      ${layoutImageHtml}
      <p class="muted" style="margin:0 0 12px;">${canEdit ? 'Choose which checklist to log.' : "View only — you don't have edit access here."}</p>
      <div id="hs-template-cards"></div>
    `;
    container.querySelector('#hs-back-home').addEventListener('click', () => renderHome(container));

    const cardsEl = container.querySelector('#hs-template-cards');
    if (!targetTemplates.length) {
      cardsEl.innerHTML = `<p class="muted">No checklist templates set up yet for ${escapeHtml(categoryLabel(currentScan.qrTarget))}.</p>`;
      return;
    }
    cardsEl.innerHTML = targetTemplates.map(t => {
      // CustomScreen templates (e.g. In/Out Log) don't write to HSLog at
      // all, so the normal Due/Overdue calculation would show "Never
      // logged" forever — that's misleading for an ongoing log, so skip
      // it entirely rather than let dueInfo() apply here.
      if (t.CustomScreen) {
        return `
          <div class="mvoa-list-item ${canEdit ? 'hs-template-card' : ''}" data-template-id="${t.TemplateID}" style="${canEdit ? 'cursor:pointer;' : ''}">
            <div class="mvoa-row">
              <span><strong>${escapeHtml(t.Name)}</strong></span>
              <span class="muted" style="font-size:0.85rem;">Ongoing log</span>
            </div>
          </div>
        `;
      }
      const due = dueInfo(t);
      const rule = frequencyRuleText(t) || templateScheduleLabel(t);
      return `
        <div class="mvoa-list-item ${canEdit ? 'hs-template-card' : ''}" data-template-id="${t.TemplateID}" style="${canEdit ? 'cursor:pointer;' : ''}">
          <div class="mvoa-row">
            <span><strong>${escapeHtml(t.Name)}</strong>${rule ? ` <span class="muted" style="font-size:0.8rem;">(${rule})</span>` : ''}</span>
            ${due.overdue ? '<span style="color:#b3261e;font-weight:700;font-size:0.85rem;">⚠️ Due</span>' : '<span class="muted" style="font-size:0.85rem;">Up to date</span>'}
          </div>
          <p class="muted" style="margin:4px 0;font-size:0.8rem;">${due.text}</p>
        </div>
      `;
    }).join('');
    if (!canEdit) return; // view-only — nothing further to wire up
    cardsEl.querySelectorAll('.hs-template-card').forEach(card => {
      card.addEventListener('click', () => {
        const t = templateById(card.dataset.templateId);
        // A handful of templates don't fit the generic scan→checklist
        // shape at all (e.g. the In/Out Log's continuous multi-entry-
        // per-day log with a weekly rollup) — CustomScreen routes those
        // to their own dedicated render function instead, while still
        // appearing in this same template-card list for discoverability.
        if (t && t.CustomScreen === 'InOutLog') { renderInOutLog(container); return; }
        if (t && t.CustomScreen === 'GardenLog') { renderGardenLog(container); return; }
        currentTemplate = t;
        currentShift = '';
        currentFloor = '';
        pendingResults = {};
        pendingPerformedBy = MVOA.getUser().name;
        renderChecklistForm(container);
      });
    });
  }

  // ───────────────────────────────────────────────────────────
  // CHECKLIST FILL FORM
  // ───────────────────────────────────────────────────────────
  // 3rd shift (9pm–7am) straddles midnight, so which calendar date its
  // entries land on depends on exactly when during the night the
  // technician submits — anywhere from "still today" (just after 9pm)
  // to "already tomorrow" (up to 7am). Grouped by raw clock-date, that
  // splits the SAME shift's entries across two different date buckets
  // depending on submission time, and can even make TONIGHT's 3rd
  // shift look already-submitted (falsely blocking a legitimate new
  // entry) purely because last night's post-midnight entry happens to
  // land on today's date. Bucket 3rd-shift entries by the date the
  // shift STARTED instead — any 3rd-shift reading logged in the early
  // morning (before noon) belongs to the PREVIOUS calendar day's shift.
  // Also used to bucket "now" itself (same function, same rule) so a
  // technician checking at 2 AM is correctly matched against last
  // night's shift, not treated as "today, brand new 3rd shift".
  function shiftDayBucket(timestampOrDate, shift) {
    const d = new Date(timestampOrDate);
    if (shift === '3rd' && d.getHours() < 12) d.setDate(d.getDate() - 1);
    return d.toDateString();
  }
  // `assetId` is optional and, when passed, scopes the check to that ONE
  // physical unit (e.g. one specific Distribution Panel) instead of the
  // whole template. Bug found in testing: for a multi-asset category this
  // used to match on TemplateID alone, so submitting Panel 1's checklist
  // today incorrectly blocked Panel 2/3/4/etc. from being submitted later
  // the SAME day too — "already submitted today" was true for the
  // template as a whole the moment ANY one panel was done. Passing the
  // currently-scanned assetId through fixes that: different panels never
  // block each other, while single-instance categories (DG Set, WTP Room
  // — always the same one assetId every time) behave exactly as before,
  // since filtering by a constant assetId never changes which rows match.
  function hasSubmittedToday(templateId, shift, assetId) {
    const todayBucket = shift ? shiftDayBucket(new Date(), shift) : new Date().toDateString();
    return logsCache.some(l => {
      if (l.TemplateID !== templateId) return false;
      if (assetId && l.AssetID !== assetId) return false;
      if (!shift) return new Date(l.Timestamp).toDateString() === todayBucket; // non-Daily: no shift concept, just "any log today"
      const matchesShift = l.Shift === shift || (l.Shift === '2nd3rd' && (shift === '2nd' || shift === '3rd'));
      if (!matchesShift) return false;
      return shiftDayBucket(l.Timestamp, shift) === todayBucket;
    });
  }
  function todaysLogFor(templateId, shift, assetId) {
    const todayBucket = shiftDayBucket(new Date(), shift);
    return logsCache.find(l =>
      l.TemplateID === templateId &&
      (!assetId || l.AssetID === assetId) &&
      (l.Shift === shift || (l.Shift === '2nd3rd' && (shift === '2nd' || shift === '3rd'))) &&
      shiftDayBucket(l.Timestamp, shift) === todayBucket
    ) || null;
  }

  // ───────────────────────────────────────────────────────────
  // FLOOR-WISE SUBMISSION (FloorWise=TRUE templates only, e.g. Club House
  // Monthly) — added 31-Aug-2026. Each floor/section is filled and
  // submitted independently instead of requiring every floor's items to
  // be answered before any submit is possible. A floor's identity comes
  // from its items' CheckItem text, which is written "Floor - Item" (e.g.
  // "Ground Floor - House Keeping", "Ground Floor - Rest Room - Lights" —
  // only the text before the FIRST " - " is taken as the floor name, so
  // an item name with a second " - " further in, like the Rest Room
  // example, still groups correctly under "Ground Floor"). Uses the
  // template's existing per-day duplicate-submission log (HSChecklistLog,
  // reusing its AssetName column to record which floor a log row covers,
  // same as AssetName already does for QR-scanned multi-asset templates)
  // rather than a new sheet column.
  function floorNameOf(checkItem) {
    const idx = (checkItem || '').indexOf(' - ');
    if (idx === -1) return null;
    const floor = checkItem.slice(0, idx).trim();
    return floor || null;
  }
  // Returns null (meaning "render as one flat list, unchanged") unless
  // EVERY item has a detectable floor prefix and there's more than one
  // distinct floor — a template with only one floor, or any item that
  // doesn't follow the "Floor - Item" naming, falls back to the original
  // combined form rather than showing a half-broken floor picker.
  function detectFloorGroups(items) {
    if (!items.length) return null;
    const order = [];
    const byFloor = new Map();
    for (const item of items) {
      const floor = floorNameOf(item.CheckItem);
      if (!floor) return null;
      if (!byFloor.has(floor)) { byFloor.set(floor, []); order.push(floor); }
      byFloor.get(floor).push(item);
    }
    if (order.length < 2) return null;
    return order.map(floor => ({ floor, items: byFloor.get(floor) }));
  }
  function hasSubmittedTodayForFloor(templateId, floor) {
    const todayStr = new Date().toDateString();
    return logsCache.some(l => l.TemplateID === templateId && l.AssetName === floor && new Date(l.Timestamp).toDateString() === todayStr);
  }

  // ───────────────────────────────────────────────────────────
  // IN-PROGRESS ROUND DRAFT — saved to localStorage so a checklist round
  // survives the page getting reloaded mid-round. This exists for a real
  // field issue reported for Security's Daily Rounds (Photo/
  // PhotoLocation items): if the ASO gets a phone call while on a round,
  // backgrounding the browser for the length of a call is much more
  // likely to lead the phone's OS to reclaim the tab and reload it from
  // scratch than the brief hand-off to the camera app is — and that
  // reload wipes every in-memory JS variable, including every photo
  // taken so far that round. Combined with hs-photo-capture below now
  // uploading each photo to Drive the moment it's taken (instead of
  // waiting for final submission), a reload like that now costs at most
  // the one item that was mid-capture when the interruption hit, not the
  // whole round.
  //
  // Scoped by template + shift/round + today's day-bucket (same
  // shiftDayBucket used by hasSubmittedToday above, so a 3rd-shift round
  // that straddles midnight keys consistently) — so a draft can never
  // bleed into a different day's or a different round's entries. Applies
  // to every shift/round-based checklist that goes through
  // renderChecklistForm/submitChecklist, not just Security's rounds —
  // same shared code path, same benefit.
  function draftKey(templateId, shift) {
    return `mvoa_hs_draft_${templateId}_${shift || 'none'}_${shiftDayBucket(new Date(), shift)}`;
  }
  function saveDraft() {
    if (!currentTemplate || !currentTemplate.TemplateID) return;
    try {
      // photoFile (a raw File/Blob) can never survive JSON serialization
      // or a reload anyway — every Photo/PhotoLocation item is uploaded
      // the moment it's captured specifically so photoFile is never the
      // only copy of it (see hs-photo-capture), so it's safe — and
      // correct — to just drop it here rather than save a stale file ref.
      const results = {};
      Object.keys(pendingResults).forEach(itemId => {
        const { photoFile, ...rest } = pendingResults[itemId];
        results[itemId] = rest;
      });
      localStorage.setItem(draftKey(currentTemplate.TemplateID, currentFloor || currentShift), JSON.stringify({
        performedBy: pendingPerformedBy, results
      }));
    } catch (e) { /* best-effort — a full/unavailable localStorage should never block the round itself */ }
  }
  let saveDraftTimer = null;
  function saveDraftDebounced() {
    clearTimeout(saveDraftTimer);
    saveDraftTimer = setTimeout(saveDraft, 400);
  }
  function loadDraft(templateId, shift) {
    try {
      const raw = localStorage.getItem(draftKey(templateId, shift));
      return raw ? JSON.parse(raw) : null;
    } catch (e) { return null; }
  }
  function clearDraft(templateId, shift) {
    try { localStorage.removeItem(draftKey(templateId, shift)); } catch (e) { /* ignore */ }
  }
  // Best-effort housekeeping so a device used for rounds every day
  // doesn't quietly accumulate an ever-growing pile of abandoned/old
  // draft entries in localStorage. Safe to run any time — only ever
  // touches this module's own draft keys, and only removes keys whose
  // date suffix isn't today's.
  function pruneOldDrafts() {
    try {
      const todaySuffix = '_' + new Date().toDateString();
      const toRemove = [];
      for (let i = 0; i < localStorage.length; i++) {
        const k = localStorage.key(i);
        if (k && k.indexOf('mvoa_hs_draft_') === 0 && k.indexOf(todaySuffix) === -1) toRemove.push(k);
      }
      toRemove.forEach(k => localStorage.removeItem(k));
    } catch (e) { /* ignore */ }
  }
  // Shift time windows: 1st 7am-2pm, 2nd 2pm-9pm, 3rd 9pm-7am (wraps
  // past midnight). Entries are only allowed within the matching
  // shift's actual clock window — e.g. 3rd shift can't be logged
  // during the day.
  function isWithinShiftWindow(shift, now) {
    const h = now.getHours() + now.getMinutes() / 60;
    if (shift === '1st') return h >= 7 && h < 14;
    if (shift === '2nd') return h >= 14 && h < 21;
    if (shift === '3rd') return h >= 21 || h < 7;
    return true;
  }
  // Which of 1st/2nd/3rd is happening right now, derived from
  // isWithinShiftWindow so the two never drift apart — used anywhere
  // that needs to name "the current shift" (e.g. the End of Shift
  // Report's empty-state message) rather than just test one shift.
  function currentShiftNow(now) {
    return ['1st', '2nd', '3rd'].find(s => isWithinShiftWindow(s, now)) || '';
  }
  function shiftWindowLabel(shift) {
    if (shift === '1st') return '7 AM – 2 PM';
    if (shift === '2nd') return '2 PM – 9 PM';
    if (shift === '3rd') return '9 PM – 7 AM';
    return '';
  }
  // ADDED Sept 2026 — same ShiftApplicability match used to build the
  // actual checklist form (see renderChecklistForm's `items` filter);
  // extracted so the shift-picker can also use it, to hide a shift with
  // nothing to check entirely rather than offering it into a dead end.
  function shiftHasApplicableItems(templateId, shift) {
    return itemsCache.some(i => i.TemplateID === templateId &&
      (i.ShiftApplicability === 'Both' || i.ShiftApplicability === shift ||
       (i.ShiftApplicability === '2nd3rd' && (shift === '2nd' || shift === '3rd'))));
  }
  // Security's "Daily Rounds Photos" doesn't fit the 1st/2nd/3rd shift
  // system at all — two fixed windows, deliberately kept as its own
  // separate mechanic rather than overloading "shift" terminology.
  // Piggybacks on the same Shift column/hasSubmittedToday/todaysLogFor
  // machinery though, since those already just compare arbitrary string
  // values — 'Round1'/'Round2' work as drop-in Shift values with zero
  // changes needed to that generic matching logic.
  function activeRoundKeys() {
    return roundWindowsCache
      .slice()
      .sort((a, b) => (parseInt(a.StartHour, 10) || 0) - (parseInt(b.StartHour, 10) || 0))
      .map(r => r.RoundKey);
  }
  function formatRoundHour(h, m) {
    h = parseInt(h, 10) || 0; m = parseInt(m, 10) || 0;
    const period = h >= 12 ? 'PM' : 'AM';
    let h12 = h % 12; if (h12 === 0) h12 = 12;
    return m ? `${h12}:${String(m).padStart(2, '0')} ${period}` : `${h12} ${period}`;
  }
  function isWithinRoundWindow(round, now) {
    const win = roundWindowsCache.find(r => r.RoundKey === round);
    if (!win) return false; // unknown/disabled round — safe default, matches "not allowed" rather than silently open
    const h = now.getHours() + now.getMinutes() / 60;
    const start = (parseInt(win.StartHour, 10) || 0) + (parseInt(win.StartMinute, 10) || 0) / 60;
    const end = (parseInt(win.EndHour, 10) || 0) + (parseInt(win.EndMinute, 10) || 0) / 60;
    return h >= start && h < end;
  }
  function roundWindowLabel(round) {
    const win = roundWindowsCache.find(r => r.RoundKey === round);
    if (!win) return '';
    return `${formatRoundHour(win.StartHour, win.StartMinute)} – ${formatRoundHour(win.EndHour, win.EndMinute)}`;
  }

  // ───────────────────────────────────────────────────────────
  // Running-hours meter guard — a cumulative meter can never go
  // backwards, so a new reading lower than the last one logged is
  // almost certainly a typo (e.g. 1886.17 instead of 1886.83). This
  // caches the most recent reading per item so it can be checked live
  // as the technician types, before the entry is ever accepted —
  // rather than only surfacing as a confusing negative "Hours Run" in
  // the report afterwards.
  // ───────────────────────────────────────────────────────────
  const lastReadingCache = {}; // itemId -> {value, timestamp} | null
  async function loadLastReadingFor(itemId) {
    if (lastReadingCache[itemId] !== undefined) return lastReadingCache[itemId];
    try {
      const results = await loadItemResults();
      const matches = results.filter(r => r.ItemID === itemId)
        .map(r => { const log = logsCache.find(l => l.LogID === r.LogID); return log ? { value: parseFloat(r.Result), timestamp: log.Timestamp } : null; })
        .filter(x => x && !isNaN(x.value))
        .sort((a, b) => a.timestamp.localeCompare(b.timestamp));
      lastReadingCache[itemId] = matches.length ? matches[matches.length - 1] : null;
    } catch (e) {
      lastReadingCache[itemId] = null; // fail open — non-critical, worst case the guard just doesn't fire this time
    }
    return lastReadingCache[itemId];
  }

  async function renderChecklistForm(container) {
    const isDaily = currentTemplate.Frequency === 'Daily';
    const isShiftBased = currentTemplate.ShiftBased === 'TRUE' || currentTemplate.ShiftBased === 'true';
    const isRoundBased = currentTemplate.RoundBased === 'TRUE' || currentTemplate.RoundBased === 'true';
    if (isDaily && isShiftBased && !currentShift) {
      const now = new Date();
      const shiftDone = { '1st': hasSubmittedToday(currentTemplate.TemplateID, '1st', currentScan.assetId),
        '2nd': hasSubmittedToday(currentTemplate.TemplateID, '2nd', currentScan.assetId),
        '3rd': hasSubmittedToday(currentTemplate.TemplateID, '3rd', currentScan.assetId) };
      const shiftBtn = (shift, label) => {
        // ADDED Sept 2026 — bug found in testing: a shift-based template
        // whose items are ALL restricted to one shift (e.g. Swimming Pool
        // Infra's daily checks are ShiftApplicability='2nd' only) still
        // offered every shift button here, and picking one with nothing
        // to check landed on an empty "No checklist items set up for
        // this template / shift" screen with a live Submit Checklist
        // button doing nothing useful. Rather than a new per-template
        // "which shifts are allowed" column, this derives it from the
        // items themselves — the same ShiftApplicability check used to
        // filter the actual form below (see the `items` filter further
        // down) — so a shift with zero applicable items is left off the
        // picker entirely instead of shown disabled or, worse, clickable
        // into a dead end.
        if (!shiftHasApplicableItems(currentTemplate.TemplateID, shift)) return '';
        if (shiftDone[shift]) {
          return `<button class="btn-secondary" disabled style="width:100%;margin-bottom:8px;opacity:0.5;cursor:not-allowed;">${label} — Already submitted today</button>`;
        }
        if (!isWithinShiftWindow(shift, now)) {
          return `<button class="btn-secondary" disabled style="width:100%;margin-bottom:8px;opacity:0.5;cursor:not-allowed;">${label} — Only allowed ${shiftWindowLabel(shift)}</button>`;
        }
        return `<button class="btn-${shift === '1st' ? 'primary' : 'secondary'} hs-shift-btn" data-shift="${shift}" style="width:100%;margin-bottom:8px;">${label}</button>`;
      };
      container.innerHTML = `
        <div class="mvoa-row" style="margin-bottom:10px;">
          <button id="hs-back-scan" class="btn-secondary">← Back</button>
          <strong>${FREQUENCY_LABEL[currentTemplate.Frequency]} — ${escapeHtml(categoryLabel(currentScan.qrTarget))}</strong>
        </div>
        <div class="card" style="max-width:420px;margin:0 0 12px 0;">
          <label>Performed By
            <input type="text" id="hs-performed-by" value="${escapeHtml(pendingPerformedBy)}">
          </label>
        </div>
        <div class="card" style="max-width:420px;margin:0;">
          <p class="muted" style="margin:0 0 10px;">Which shift is this for?</p>
          ${shiftBtn('1st', '1st Shift')}
          ${shiftBtn('2nd', '2nd Shift')}
          ${shiftBtn('3rd', '3rd Shift')}
        </div>
      `;
      container.querySelector('#hs-performed-by').addEventListener('input', (e) => { pendingPerformedBy = e.target.value; });
      container.querySelector('#hs-back-scan').addEventListener('click', () => renderScanResult(container));
      container.querySelectorAll('.hs-shift-btn').forEach(btn => {
        btn.addEventListener('click', () => { currentShift = btn.dataset.shift; renderChecklistForm(container); });
      });
      return;
    }

    if (isDaily && isRoundBased && !currentShift) {
      const now = new Date();
      const roundKeys = activeRoundKeys();
      const roundDone = {};
      roundKeys.forEach(k => { roundDone[k] = hasSubmittedToday(currentTemplate.TemplateID, k, currentScan.assetId); });
      const roundBtn = (round, idx) => {
        const label = shiftLabel(round);
        if (roundDone[round]) {
          return `<button class="btn-secondary" disabled style="width:100%;margin-bottom:8px;opacity:0.5;cursor:not-allowed;">${label} — Already submitted today</button>`;
        }
        if (!isWithinRoundWindow(round, now)) {
          return `<button class="btn-secondary" disabled style="width:100%;margin-bottom:8px;opacity:0.5;cursor:not-allowed;">${label} — Only allowed ${roundWindowLabel(round)}</button>`;
        }
        return `<button class="btn-${idx === 0 ? 'primary' : 'secondary'} hs-round-btn" data-round="${round}" style="width:100%;margin-bottom:8px;">${label}</button>`;
      };
      container.innerHTML = `
        <div class="mvoa-row" style="margin-bottom:10px;">
          <button id="hs-back-scan" class="btn-secondary">← Back</button>
          <strong>${FREQUENCY_LABEL[currentTemplate.Frequency]} — ${escapeHtml(categoryLabel(currentScan.qrTarget))}</strong>
        </div>
        <div class="card" style="max-width:420px;margin:0 0 12px 0;">
          <label>Performed By (ASO)
            <input type="text" id="hs-performed-by" value="${escapeHtml(pendingPerformedBy)}">
          </label>
        </div>
        <div class="card" style="max-width:420px;margin:0;">
          <p class="muted" style="margin:0 0 10px;">Which round is this for?</p>
          ${roundKeys.length ? roundKeys.map((k, i) => roundBtn(k, i)).join('') : '<p class="muted">No round windows configured — check HSRoundWindows.</p>'}
        </div>
      `;
      container.querySelector('#hs-performed-by').addEventListener('input', (e) => { pendingPerformedBy = e.target.value; });
      container.querySelector('#hs-back-scan').addEventListener('click', () => renderScanResult(container));
      container.querySelectorAll('.hs-round-btn').forEach(btn => {
        btn.addEventListener('click', () => { currentShift = btn.dataset.round; renderChecklistForm(container); });
      });
      return;
    }

    if (isDaily && !isShiftBased && !isRoundBased && hasSubmittedToday(currentTemplate.TemplateID, null, currentScan.assetId)) {
      const tomorrow = new Date(); tomorrow.setDate(tomorrow.getDate() + 1); tomorrow.setHours(0, 0, 0, 0);
      container.innerHTML = `
        <div class="mvoa-row" style="margin-bottom:10px;">
          <button id="hs-back-scan" class="btn-secondary">← Back</button>
          <strong>${FREQUENCY_LABEL[currentTemplate.Frequency]} — ${escapeHtml(categoryLabel(currentScan.qrTarget))}</strong>
        </div>
        <div class="card" style="max-width:420px;margin:0;">
          <p class="muted" style="margin:0;">Already submitted today. Next entry allowed from ${tomorrow.toLocaleDateString()}.</p>
        </div>
      `;
      container.querySelector('#hs-back-scan').addEventListener('click', () => renderScanResult(container));
      return;
    }

    // Re-verify right as the actual checklist form loads for the chosen
    // shift/round — closes the gap between "shift-selection screen was
    // rendered" (which only checked hasSubmittedToday at THAT moment)
    // and "technician actually opens the form", during which another
    // submission for the same shift could land (a second device, a
    // stale/cached screen left open, etc.). Full-screen block here
    // instead of letting them fill out the whole form only to hit the
    // plain-text error at final submit — this is the duplicate-log
    // scenario that caused HSLOG-0240/HSLOG-0244 (and the Jul 30 1st/2nd
    // shift pairs) to collide on the same day+shift in the reports.
    if (isDaily && (isShiftBased || isRoundBased) && currentShift && hasSubmittedToday(currentTemplate.TemplateID, currentShift, currentScan.assetId)) {
      const existingLog = todaysLogFor(currentTemplate.TemplateID, currentShift, currentScan.assetId);
      container.innerHTML = `
        <div class="mvoa-row" style="margin-bottom:10px;">
          <button id="hs-back-scan" class="btn-secondary">← Back</button>
          <strong>${FREQUENCY_LABEL[currentTemplate.Frequency]} — ${escapeHtml(categoryLabel(currentScan.qrTarget))}</strong>
        </div>
        <div class="card" style="max-width:420px;margin:0;">
          <p style="margin:0;font-weight:700;color:#b3261e;">⚠️ ${shiftLabel(currentShift)} has already been submitted today${existingLog && existingLog.PerformedBy ? ' by ' + escapeHtml(existingLog.PerformedBy) : ''}${existingLog && existingLog.Timestamp ? ' at ' + new Date(existingLog.Timestamp).toLocaleTimeString() : ''}.</p>
          <p class="muted" style="margin:8px 0 0;">Submitting again would create a duplicate entry for this shift. Go back and pick a different shift, or contact your facility manager if this looks wrong.</p>
        </div>
      `;
      container.querySelector('#hs-back-scan').addEventListener('click', () => { currentShift = ''; renderChecklistForm(container); });
      return;
    }

    const items = itemsCache
      .filter(i => i.TemplateID === currentTemplate.TemplateID)
      .filter(i => !isDaily || i.ShiftApplicability === 'Both' || i.ShiftApplicability === currentShift ||
        (i.ShiftApplicability === '2nd3rd' && (currentShift === '2nd' || currentShift === '3rd')))
      // "Diesel Level Before Top Up" and "Diesel Topped Up" (stored on
      // the "Diesel Level After Top Up" item — see loadDgOperationsData's
      // header comment) are BOTH force-EXCLUDED from this form,
      // regardless of ShiftApplicability. Before Top Up used to be
      // force-included and required here instead (every shift, so the
      // Diesel Consumed math would always have a shift-start reading)
      // — removed 26-Aug-2026 after it was found technicians were
      // routinely entering 0% and confirming past the recheck warning
      // without actually checking the gauge, which silently zeroed out
      // Diesel Consumed for real shifts (see loadDgOperationsData's
      // header comment). "Fuel Level" is the sole shift-start reading
      // now. "Diesel Topped Up" only ever gets entered through the
      // separate "Log Diesel Top-Up" screen, since a top-up can happen
      // any time during the shift (well after this form is submitted),
      // not necessarily at shift start.
      .filter(i => !(isShiftBased && /diesel level (before|after) top up/i.test(i.CheckItem)))
      .sort((a, b) => (parseInt(a.SeqNo, 10) || 0) - (parseInt(b.SeqNo, 10) || 0));

    // FLOOR PICKER — FloorWise=TRUE templates only (e.g. Club House
    // Monthly). Shows one button per floor instead of one combined form,
    // so each floor can be filled and submitted on its own. Falls through
    // to the normal combined form below if the flag isn't set, or if
    // detectFloorGroups can't cleanly split these items into 2+ floors.
    const isFloorWise = currentTemplate.FloorWise === 'TRUE' || currentTemplate.FloorWise === 'true';
    const floorGroups = isFloorWise ? detectFloorGroups(items) : null;
    if (floorGroups && !currentFloor) {
      const floorBtn = (floor) => {
        if (hasSubmittedTodayForFloor(currentTemplate.TemplateID, floor)) {
          return `<button class="btn-secondary" disabled style="width:100%;margin-bottom:8px;opacity:0.5;cursor:not-allowed;">${escapeHtml(floor)} — Already submitted today</button>`;
        }
        return `<button class="btn-primary hs-floor-btn" data-floor="${escapeHtml(floor)}" style="width:100%;margin-bottom:8px;">${escapeHtml(floor)}</button>`;
      };
      container.innerHTML = `
        <div class="mvoa-row" style="margin-bottom:10px;">
          <button id="hs-back-scan" class="btn-secondary">← Back</button>
          <strong>${FREQUENCY_LABEL[currentTemplate.Frequency]} — ${escapeHtml(categoryLabel(currentScan.qrTarget))}</strong>
        </div>
        <div class="card" style="max-width:420px;margin:0;">
          <p class="muted" style="margin:0 0 10px;">Which floor/section is this for? Each one can be filled in and submitted on its own, with its own notes.</p>
          ${floorGroups.map(g => floorBtn(g.floor)).join('')}
        </div>
      `;
      container.querySelector('#hs-back-scan').addEventListener('click', () => renderScanResult(container));
      container.querySelectorAll('.hs-floor-btn').forEach(btn => {
        btn.addEventListener('click', () => { currentFloor = btn.dataset.floor; pendingResults = {}; renderChecklistForm(container); });
      });
      return;
    }
    // Once a floor is chosen (or this isn't a FloorWise template at all),
    // the rest of the form works exactly as before, just scoped to that
    // floor's items when floorGroups is set.
    const floorItems = (floorGroups && currentFloor) ? items.filter(i => floorNameOf(i.CheckItem) === currentFloor) : items;

    // ALREADY-INSPECTED-THIS-CYCLE WARNING — Daily's own duplicate
    // protection is the hasSubmittedToday guards above (which fully
    // block re-entry); Weekly/Monthly/BiMonthly had no equivalent at
    // all. Nothing previously stopped someone re-scanning an
    // already-inspected panel again within its own due window (e.g. a
    // Distribution Panel inspected on the 9th, re-scanned on the 12th —
    // both inside the same 8-14 window) — dueInfo() already knows this
    // cycle is "done" for this asset, so this surfaces it as a
    // confirmable warning right as the form is about to open, instead of
    // silently letting a second entry double up. Gated on "genuinely
    // fresh round start" (same signal the draft-restore check right
    // below uses) so it only asks once per scan, not on every re-render
    // of an already-in-progress round.
    if (!isDaily && !isFloorWise && Object.keys(pendingResults).length === 0) {
      const due = dueInfo(currentTemplate, currentScan.assetId);
      if (due.done) {
        const assetPart = currentScan.assetName ? ` for ${currentScan.assetName}` : '';
        const proceed = confirm(`This checklist${assetPart} was already submitted this cycle (${due.text}). Submit another entry anyway?`);
        if (!proceed) {
          if (categoryHasMultipleAssets(currentScan.qrTarget)) {
            const qrTarget = currentScan.qrTarget;
            currentTemplate = null; currentScan = null;
            renderScanNextAssetPrompt(container, qrTarget, null);
          } else {
            currentTemplate = null;
            renderScanResult(container);
          }
          return;
        }
      }
    }

    // RESTORE IN-PROGRESS DRAFT — if this exact round/shift/floor was
    // already partway filled in before the page got reloaded (see the IN-
    // PROGRESS ROUND DRAFT block above hasSubmittedToday), pick it back
    // up here instead of starting blank. Only fires when pendingResults
    // is genuinely empty, which only happens right when a fresh round
    // starts (template-card / floor-button click resets it) — normal
    // navigation within an already-in-progress round (tapping Pass/Fail,
    // capturing a photo, etc.) never re-runs this function's top-level
    // body in a way that could clobber answers currently being edited.
    let restoredDraft = false;
    if (Object.keys(pendingResults).length === 0) {
      const draft = loadDraft(currentTemplate.TemplateID, currentFloor || currentShift);
      if (draft && draft.results && Object.keys(draft.results).length) {
        pendingResults = draft.results;
        if (draft.performedBy) pendingPerformedBy = draft.performedBy;
        restoredDraft = true;
      }
    }

    // Preload the last recorded reading for any running-hours meter on
    // this template, so the live backwards-reading guard below has it
    // ready the moment the technician starts typing. (Diesel Level
    // Before Top Up used to be preloaded here too, back when it was
    // force-included on this form — no longer relevant now that it's
    // excluded above.)
    await Promise.all(floorItems.filter(i => /running hours/i.test(i.CheckItem)).map(i => loadLastReadingFor(i.ItemID)));

    const showZone = currentTemplate.ShowZoneOfDay === 'TRUE' || currentTemplate.ShowZoneOfDay === 'true';
    container.innerHTML = `
      <div class="mvoa-row" style="margin-bottom:10px;">
        <button id="hs-back-scan" class="btn-secondary">← Back</button>
        <strong>${FREQUENCY_LABEL[currentTemplate.Frequency]}${isShiftBased ? ' (' + shiftLabel(currentShift) + ' shift)' : isRoundBased ? ' — ' + shiftLabel(currentShift) : currentFloor ? ' — ' + escapeHtml(currentFloor) : ''} — ${escapeHtml(categoryLabel(currentScan.qrTarget))}</strong>
      </div>
      ${showZone ? `<div class="card" style="max-width:600px;margin:0 0 12px 0;background:#eef6fb;"><p style="margin:0;font-weight:700;color:var(--mvoa-blue);">📍 Today's Zone: ${escapeHtml(landscapeZoneForToday())}</p></div>` : ''}
      ${restoredDraft ? `<div class="card" style="max-width:600px;margin:0 0 12px 0;background:#fff8e1;"><p style="margin:0;font-weight:700;color:#8a6d00;">↺ Restored your progress from before the app closed — anything already filled in or photographed is still here.</p></div>` : ''}
      <div class="card" style="max-width:600px;margin:0 0 12px 0;">
        <label>Performed By
          <input type="text" id="hs-performed-by" value="${escapeHtml(pendingPerformedBy)}">
        </label>
      </div>
      <div id="hs-items-list"></div>
      <div class="card" style="max-width:600px;margin:12px 0;">
        ${isShiftBased ? `<p class="muted" style="margin:0;">Reporting an event during your shift? Use "📝 End of Shift Report" from Home after submitting this checklist.</p>` : `
        <label>Overall Notes ${currentTemplate.RequireOverallNotes === 'TRUE' || currentTemplate.RequireOverallNotes === 'true' ? '(required)' : '(optional)'}
          <textarea id="hs-overall-notes" rows="2"></textarea>
        </label>`}
        <button id="hs-submit-btn" class="btn-primary" style="width:100%;margin-top:8px;">Submit${currentFloor ? ' ' + escapeHtml(currentFloor) : ''} Checklist</button>
        <p class="error-text" id="hs-form-error"></p>
      </div>
    `;
    container.querySelector('#hs-performed-by').addEventListener('input', (e) => { pendingPerformedBy = e.target.value; saveDraftDebounced(); });
    container.querySelector('#hs-back-scan').addEventListener('click', () => {
      if (floorGroups) { currentFloor = ''; pendingResults = {}; renderChecklistForm(container); }
      else { currentShift = ''; renderScanResult(container); }
    });

    const listEl = container.querySelector('#hs-items-list');
    if (!floorItems.length) {
      listEl.innerHTML = `<p class="muted">No checklist items set up for this template${isShiftBased ? ' / shift' : ''}.</p>`;
    } else {
      listEl.innerHTML = floorItems.map(item => renderItemRow(item)).join('');
      wireItemInputs(listEl, floorItems);
    }

    container.querySelector('#hs-submit-btn').addEventListener('click', () => submitChecklist(container, floorItems, !!floorGroups));
  }

  function renderItemRow(item) {
    const current = pendingResults[item.ItemID] || {};
    let inputHtml = '';
    if (item.InputType === 'PassFail') {
      inputHtml = `
        <div style="display:flex;gap:8px;margin-top:6px;">
          <button class="hs-pf-btn ${current.result === 'Pass' ? 'btn-primary' : 'btn-secondary'}" data-item-id="${item.ItemID}" data-value="Pass" style="flex:1;">✓ Pass</button>
          <button class="hs-pf-btn ${current.result === 'Fail' ? 'btn-primary' : 'btn-secondary'}" data-item-id="${item.ItemID}" data-value="Fail" style="flex:1;background:${current.result === 'Fail' ? '#b3261e' : ''};">✕ Fail</button>
        </div>
        <textarea class="hs-remarks-input" data-item-id="${item.ItemID}" rows="2" placeholder="${current.result === 'Fail' ? 'Remarks (required for Fail)' : 'Notes (optional)'}" style="width:100%;margin-top:6px;box-sizing:border-box;">${escapeHtml(current.remarks || '')}</textarea>
      `;
    } else if (item.InputType === 'Numeric') {
      // If FailThreshold is set, auto-evaluates Pass/Fail as the
      // technician types (e.g. Battery Voltage, Fuel Level). If blank,
      // this is a plain data-capture field with no pass/fail meaning
      // (e.g. Running Hours in Shift) — just records the number.
      // Deliberately does NOT replace the row's outerHTML on every
      // keystroke (unlike PassFail/Dropdown) — that would recreate the
      // <input> and steal focus mid-typing. Status updates in place.
      const hasThreshold = item.FailThreshold !== '' && item.FailThreshold !== undefined;
      const statusText = current.remarks
        ? (hasThreshold ? (current.result === 'Fail' ? '✕ Fail — ' : '✓ Pass — ') + current.remarks : current.remarks)
        : '';
      const statusColor = hasThreshold ? (current.result === 'Fail' ? '#b3261e' : current.result === 'Pass' ? 'green' : 'inherit') : 'inherit';
      // ADDED Sept 2026, per explicit instruction — a cumulative
      // running-hours meter is entered as two separate boxes (Hours,
      // whole number + Minutes, to 2 decimal places) instead of one
      // combined decimal-hours box. This exists specifically to make a
      // real incorrect entry (a technician meant to type "1921.19" and
      // typed "192119" instead, losing the decimal point) structurally
      // impossible going forward — there's no longer a single box where
      // a missing decimal point can turn 19 minutes into 19,000 hours.
      // IMPORTANT — the Minutes box maps directly onto the two digits
      // after the decimal point (hours + minutes/100), NOT true 60-based
      // clock minutes (hours + minutes/60). That matches how every
      // existing reading in this sheet already reads — "1920.08" means
      // 1920 hrs and (what the field calls) "08" minutes, not 1920
      // hours plus 8/60 of an hour — so Hours=1921 / Minutes=19 must
      // combine back to 1921.19, and 1921.19 must split back out to
      // Hours=1921 / Minutes=19, not 11.4. Getting this backwards was a
      // real bug caught before shipping (round1 of this feature used
      // /60 and *60 here) — the combined value is still exactly what
      // flows into numericValue/Result/Remarks below (see
      // applyNumericEntry in the 'input' listener), so the storage
      // format, the backwards-reading guard, and every report
      // calculation that reads this item stay unchanged; only how the
      // technician types the number in is different.
      const isRunningHours = /running hours/i.test(item.CheckItem || '');
      if (isRunningHours) {
        const existingVal = current.numericValue;
        const hasExisting = existingVal !== undefined && existingVal !== null && existingVal !== '' && !isNaN(existingVal);
        const hoursPart = hasExisting ? Math.floor(existingVal) : '';
        const minutesPart = hasExisting ? Math.round((existingVal - Math.floor(existingVal)) * 10000) / 100 : '';
        inputHtml = `
          <div style="display:flex;gap:8px;align-items:center;margin-top:6px;flex-wrap:wrap;">
            <input type="number" step="1" min="0" inputmode="numeric" class="hs-numeric-hours-input" data-item-id="${item.ItemID}" value="${hoursPart === '' ? '' : escapeHtml(String(hoursPart))}" placeholder="Hours" style="flex:1;min-width:80px;">
            <span class="muted">hr</span>
            <input type="number" step="0.01" min="0" max="59.99" inputmode="decimal" class="hs-numeric-minutes-input" data-item-id="${item.ItemID}" value="${minutesPart === '' ? '' : escapeHtml(String(minutesPart))}" placeholder="Minutes" style="flex:1;min-width:80px;">
            <span class="muted">min</span>
          </div>
          <p class="hs-numeric-status" data-item-id="${item.ItemID}" style="margin:4px 0 0;font-size:0.85rem;font-weight:700;color:${statusColor};">${escapeHtml(statusText)}</p>
          <label class="hs-outlier-confirm-wrap ${current.outlierFlag ? '' : 'hidden'}" data-item-id="${item.ItemID}" style="display:flex;align-items:center;gap:6px;margin-top:6px;font-size:0.85rem;color:#b3261e;">
            <input type="checkbox" class="hs-outlier-confirm-cb" data-item-id="${item.ItemID}" ${current.outlierConfirmed ? 'checked' : ''}>
            I've rechecked — this reading is correct, submit it anyway
          </label>
        `;
      } else {
      inputHtml = `
        <div style="display:flex;gap:8px;align-items:center;margin-top:6px;">
          <input type="number" step="any" inputmode="decimal" class="hs-numeric-input" data-item-id="${item.ItemID}" value="${current.numericValue !== undefined ? escapeHtml(String(current.numericValue)) : ''}" placeholder="Enter value" style="flex:1;">
          <span class="muted">${escapeHtml(item.Unit || '')}</span>
        </div>
        <p class="hs-numeric-status" data-item-id="${item.ItemID}" style="margin:4px 0 0;font-size:0.85rem;font-weight:700;color:${statusColor};">${escapeHtml(statusText)}</p>
        <label class="hs-outlier-confirm-wrap ${current.outlierFlag ? '' : 'hidden'}" data-item-id="${item.ItemID}" style="display:flex;align-items:center;gap:6px;margin-top:6px;font-size:0.85rem;color:#b3261e;">
          <input type="checkbox" class="hs-outlier-confirm-cb" data-item-id="${item.ItemID}" ${current.outlierConfirmed ? 'checked' : ''}>
          I've rechecked — this reading is correct, submit it anyway
        </label>
      `;
      }
    } else if (item.InputType === 'Dropdown') {
      const opts = itemOptionsCache.filter(o => o.ItemID === item.ItemID).sort((a, b) => (parseInt(a.OptionOrder, 10) || 0) - (parseInt(b.OptionOrder, 10) || 0));
      inputHtml = `
        <select class="hs-dropdown-input" data-item-id="${item.ItemID}" style="margin-top:6px;">
          <option value="">— Select —</option>
          ${opts.map(o => `<option value="${escapeHtml(o.OptionValue)}" ${current.result === o.OptionValue ? 'selected' : ''}>${escapeHtml(o.OptionValue)}</option>`).join('')}
        </select>
      `;
    } else if (item.InputType === 'AssetList') {
      // Zero or more entries, each either typed (pre-filled with the
      // item's AssetPrefix so the technician only fills in the suffix)
      // or scanned (overwrites the whole field with the scanned code).
      // Zero entries is a fully valid "nothing to report" state — this
      // is never required, never blocks submission.
      const entries = current.entries || [];
      const prefix = item.AssetPrefix || '';
      // Button label used to be hardcoded "Light" (only correct for
      // Street Lights). Derived instead from the item's own CheckItem
      // text so any AssetList item (CCTV, future ones) gets a sensible
      // label with no schema change needed — e.g. "CCTV Not Working"
      // -> "+ Add Another CCTV". Falls back to "Entry" if the item
      // doesn't follow that "<noun> Not Working" phrasing.
      const assetNoun = (item.CheckItem || '').replace(/\s*Not Working$/i, '').trim() || 'Entry';
      inputHtml = `
        <div class="hs-assetlist-entries" data-item-id="${item.ItemID}">
          ${entries.map((val, idx) => `
            <div class="mvoa-row" style="gap:6px;margin-top:6px;">
              <input type="text" class="hs-assetlist-input" data-item-id="${item.ItemID}" data-idx="${idx}" value="${escapeHtml(val)}" style="flex:1;">
              <button class="btn-secondary hs-assetlist-scan" data-item-id="${item.ItemID}" data-idx="${idx}" style="padding:6px 10px;margin:0;">📷</button>
              <button class="btn-secondary hs-assetlist-remove" data-item-id="${item.ItemID}" data-idx="${idx}" style="padding:6px 10px;margin:0;">✕</button>
            </div>
          `).join('')}
        </div>
        <button class="btn-secondary hs-assetlist-add" data-item-id="${item.ItemID}" data-prefix="${escapeHtml(prefix)}" style="margin-top:6px;width:100%;">+ Add Another ${escapeHtml(assetNoun)}</button>
      `;
    } else if (item.InputType === 'Photo' || item.InputType === 'PhotoLocation') {
      // Security's Daily Rounds — the photo itself IS the check (Note 3:
      // no photo = Fail), captured live via the camera rather than
      // picked from gallery, since the whole point is proof of presence
      // at the moment of the round. 'PhotoLocation' additionally needs a
      // free-text location name (Locations 2/3 aren't fixed — the ASO
      // says where they went), 'Photo' alone is for the fixed Main Gate
      // location. Round-window COMPLIANCE (was this round done inside
      // its window) still goes off this log entry's own Timestamp,
      // recorded once at final submission — that's correct as-is.
      // Per-photo DISPLAY time (Rounds Monthly Report) is different: it
      // uses each photo's own capture moment (see hs-photo-capture /
      // "Time:" in Remarks below), since Main Gate, Location 2, and
      // Location 3 are a walk apart and get photographed several
      // minutes apart in practice, not simultaneously at submission.
      // hasPhoto keys off photoUrl (the uploaded-to-Drive result), not
      // just photoName — a photo that's mid-upload or failed to upload
      // has a photoName but no photoUrl yet, and must NOT show as "✓
      // done" until it's actually, safely stored. See hs-photo-capture
      // above, which now uploads the moment the photo is taken.
      const hasPhoto = !!current.photoUrl;
      const uploading = !!current.photoUploading;
      inputHtml = `
        ${item.InputType === 'PhotoLocation' ? `
          <input type="text" class="hs-photoloc-input" data-item-id="${item.ItemID}" value="${escapeHtml(current.locationText || '')}" placeholder="Which location did you enter?" style="width:100%;margin-top:6px;box-sizing:border-box;">
        ` : ''}
        <div style="display:flex;align-items:center;gap:8px;margin-top:6px;">
          <button class="btn-secondary hs-photo-capture" data-item-id="${item.ItemID}" ${uploading ? 'disabled' : ''} style="margin:0;">📷 ${uploading ? 'Uploading…' : hasPhoto ? 'Retake Photo' : 'Take Photo'}</button>
          ${hasPhoto && !uploading ? `<span class="muted" style="font-size:0.8rem;">✓ ${escapeHtml(current.photoName)} uploaded</span>` : ''}
        </div>
        ${current.photoError ? `<p class="error-text" style="margin:4px 0 0;font-size:0.8rem;">⚠️ ${escapeHtml(current.photoError)}</p>` : ''}
      `;
    } else { // Text
      inputHtml = `<textarea class="hs-text-input" data-item-id="${item.ItemID}" rows="2" style="width:100%;margin-top:6px;box-sizing:border-box;">${escapeHtml(current.result || '')}</textarea>`;
    }
    return `
      <div class="mvoa-list-item" data-item-row="${item.ItemID}">
        <strong>${escapeHtml(item.CheckItem)}</strong>
        ${item.Requirement ? `<p class="muted" style="margin:2px 0;font-size:0.85rem;">${escapeHtml(item.Requirement)}</p>` : ''}
        ${item.DayApplicability === 'WeeklyOnce' ? `<p class="muted" style="margin:2px 0;font-size:0.8rem;">Weekly — log on any day this week</p>` : ''}
        ${(item.DayApplicability && item.DayApplicability !== 'WeeklyOnce') ? `<p class="muted" style="margin:2px 0;font-size:0.8rem;">${isItemDueToday(item) ? `Scheduled today (${escapeHtml(item.DayApplicability)})` : `Not scheduled today (${escapeHtml(item.DayApplicability)}) — optional`}</p>` : ''}
        ${(!item.DayApplicability && currentTemplate && currentTemplate.Frequency === 'Daily') ? `<p class="muted" style="margin:2px 0;font-size:0.8rem;">Daily</p>` : ''}
        ${inputHtml}
      </div>
    `;
  }

  // Event delegation on the container itself, wired ONCE — not one
  // listener per button re-attached after every re-render. The
  // previous approach re-queried and re-attached listeners to EVERY
  // button each time any single one was clicked, so a few taps left
  // buttons with several stacked listeners firing per click, which is
  // what caused Pass/Fail to stop responding correctly. Delegation
  // survives a row's outerHTML being replaced, since the listener
  // lives on the parent, not the child being swapped out.
  function wireItemInputs(listEl, items) {
    if (listEl._hsWired) return; // guard: never wire the same container twice
    listEl._hsWired = true;

    listEl.addEventListener('click', (e) => {
      const addBtn = e.target.closest('.hs-assetlist-add');
      if (addBtn) {
        const itemId = addBtn.dataset.itemId;
        const item = items.find(i => i.ItemID === itemId);
        pendingResults[itemId] = pendingResults[itemId] || {};
        pendingResults[itemId].entries = pendingResults[itemId].entries || [];
        pendingResults[itemId].entries.push(addBtn.dataset.prefix || '');
        const row = listEl.querySelector(`[data-item-row="${itemId}"]`);
        if (row && item) row.outerHTML = renderItemRow(item);
        saveDraft();
        return;
      }
      const removeBtn = e.target.closest('.hs-assetlist-remove');
      if (removeBtn) {
        const itemId = removeBtn.dataset.itemId;
        const idx = parseInt(removeBtn.dataset.idx, 10);
        const item = items.find(i => i.ItemID === itemId);
        if (pendingResults[itemId] && pendingResults[itemId].entries) pendingResults[itemId].entries.splice(idx, 1);
        const row = listEl.querySelector(`[data-item-row="${itemId}"]`);
        if (row && item) row.outerHTML = renderItemRow(item);
        saveDraft();
        return;
      }
      const scanBtn = e.target.closest('.hs-assetlist-scan');
      if (scanBtn) {
        const itemId = scanBtn.dataset.itemId;
        const idx = parseInt(scanBtn.dataset.idx, 10);
        const item = items.find(i => i.ItemID === itemId);
        scanAssetIdOnly().then(assetId => {
          if (!assetId || !pendingResults[itemId] || !pendingResults[itemId].entries) return; // cancelled
          pendingResults[itemId].entries[idx] = assetId;
          const row = listEl.querySelector(`[data-item-row="${itemId}"]`);
          if (row && item) row.outerHTML = renderItemRow(item);
          saveDraft();
        });
        return;
      }
      const photoBtn = e.target.closest('.hs-photo-capture');
      if (photoBtn) {
        const itemId = photoBtn.dataset.itemId;
        const item = items.find(i => i.ItemID === itemId);
        // Forces the actual camera (not gallery/file picker) — proof of
        // presence at the moment of the round is the whole point.
        MVOA.pickAttachment({ photoOnly: true, useCamera: true }).then(async a => {
          if (!a) return; // cancelled
          // Stamp the moment THIS photo was actually taken — Main Gate,
          // Location 2, and Location 3 are a walk apart, so by the time
          // the whole round gets submitted at the end they were taken
          // several minutes apart, not simultaneously. Prefer the
          // camera file's own lastModified (the true capture instant)
          // and only fall back to "now" if a browser/device doesn't
          // expose it.
          const capturedAt = (a.file && typeof a.file.lastModified === 'number' && a.file.lastModified > 0)
            ? new Date(a.file.lastModified).toISOString()
            : new Date().toISOString();
          // Uploaded to Drive right here, the moment it's taken — NOT
          // deferred to final submission like before. This is the actual
          // fix for the reported field issue: if the ASO gets a phone
          // call mid-round, the browser can get reclaimed and reloaded
          // by the phone's OS while backgrounded for the call, wiping
          // every in-memory variable (including any photo still only
          // held as an unsent file). Uploading immediately means any
          // photo already taken before that happens is safely stored in
          // Drive regardless of what happens to the page afterward —
          // only the one photo genuinely mid-capture when the
          // interruption hits would ever need retaking.
          pendingResults[itemId] = Object.assign({}, pendingResults[itemId], { photoUploading: true, photoName: a.name, photoError: '' });
          let row = listEl.querySelector(`[data-item-row="${itemId}"]`);
          if (row && item) row.outerHTML = renderItemRow(item);
          try {
            const filenameBase = `${currentTemplate.TemplateID}_${currentShift || 'na'}_${itemId}_${Date.now()}_${a.name}`;
            const photoUrl = await MVOA.uploadPhotoToDrive(a.file, filenameBase);
            pendingResults[itemId] = Object.assign({}, pendingResults[itemId], { photoUrl, photoName: a.name, capturedAt, photoUploading: false, photoError: '' });
            saveDraft();
          } catch (err) {
            // Surface the failure immediately, while the ASO is still
            // standing at that location — better than silently losing it
            // and only finding out at final submission, far from the spot.
            pendingResults[itemId] = Object.assign({}, pendingResults[itemId], { photoUploading: false, photoError: (err && err.message) || 'Upload failed — check your connection and try again.' });
          }
          row = listEl.querySelector(`[data-item-row="${itemId}"]`);
          if (row && item) row.outerHTML = renderItemRow(item);
        });
        return;
      }
      const btn = e.target.closest('.hs-pf-btn');
      if (!btn) return;
      const itemId = btn.dataset.itemId;
      const value = btn.dataset.value;
      pendingResults[itemId] = Object.assign({}, pendingResults[itemId], { result: value });
      const row = listEl.querySelector(`[data-item-row="${itemId}"]`);
      const item = items.find(i => i.ItemID === itemId);
      if (row && item) row.outerHTML = renderItemRow(item);
      saveDraft();
    });

    // Shared numeric-entry pipeline — takes an already-parsed, combined
    // decimal value and runs it through the outlier guard / threshold
    // Pass-Fail evaluation / running-hours backwards-reading guard /
    // Result+Remarks construction, exactly as before. Extracted out of
    // the 'input' listener below (ADDED Sept 2026) so BOTH the plain
    // single-box Numeric field AND the new split Hours+Minutes
    // running-hours field (same section, per explicit instruction) feed
    // into one identical code path — neither the storage format nor any
    // of the existing guards change, only how the technician types the
    // number in.
    function applyNumericEntry(itemId, item, val, statusEl) {
      if (!item || isNaN(val)) {
        pendingResults[itemId] = {};
        if (statusEl) { statusEl.textContent = ''; }
        return;
      }
      const unit = item.Unit || '';
      const hasThreshold = item.FailThreshold !== '' && item.FailThreshold !== undefined;
      const confirmWrap = listEl.querySelector(`.hs-outlier-confirm-wrap[data-item-id="${itemId}"]`);
      const confirmCb = confirmWrap ? confirmWrap.querySelector('.hs-outlier-confirm-cb') : null;

      // Outlier guard — independent of Pass/Fail: a value can be
      // technically "Pass" (e.g. 32bar isn't below the 3.2bar fail
      // threshold) yet still be an obvious typo (32 instead of 3.2).
      // TypicalValue (optional, per item) defines a ±20% plausible
      // band; outside it, the entry isn't blocked, but it does need
      // an explicit "yes, I checked, this is right" before it's
      // accepted — and even then it's flagged through to the
      // Monthly Report and a Maintenance task, not silently accepted.
      function applyOutlierGuard(result, remarks) {
        const typical = parseFloat(item.TypicalValue);
        const hasTypical = !isNaN(typical) && typical !== 0;
        const outOfRange = hasTypical && (val < typical * 0.8 || val > typical * 1.2);
        if (!outOfRange) {
          pendingResults[itemId] = { result, remarks, numericValue: val };
          if (confirmWrap) { confirmWrap.classList.add('hidden'); if (confirmCb) confirmCb.checked = false; }
          return false;
        }
        pendingResults[itemId] = { result, remarks, numericValue: val, outlierFlag: true, outlierConfirmed: false };
        if (confirmWrap) { confirmWrap.classList.remove('hidden'); if (confirmCb) confirmCb.checked = false; }
        return true;
      }

      if (!hasThreshold) {
        // Plain data-capture field (e.g. Running Hours in Shift) —
        // no pass/fail meaning, just record the number as-is — EXCEPT
        // for a running-hours meter, which gets a live backwards-
        // reading guard: a cumulative meter can't decrease, so a
        // lower value than last time is flagged before it's ever
        // accepted, not just discovered later in the report.
        if (/running hours/i.test(item.CheckItem)) {
          const last = lastReadingCache[itemId];
          if (last && val < last.value) {
            pendingResults[itemId] = { result: String(val), remarks: `Recorded: ${val}${unit}`, numericValue: val, belowLastReading: true };
            if (statusEl) {
              statusEl.innerHTML = `⚠️ This is LOWER than the last recorded reading (${last.value}${unit} on ${formatDate(last.timestamp)}) — a running-hours meter can't go backwards. Please double-check this value.`;
              statusEl.style.color = '#b3261e';
            }
            saveDraftDebounced();
            return;
          }
        }
        // VESTIGIAL as of 26-Aug-2026: "Diesel Level Before Top Up" is
        // now force-EXCLUDED from this form's items list (see
        // renderChecklistForm), so this branch can't currently fire —
        // left in place, harmlessly unreachable, in case that item is
        // ever reintroduced under this same name. Originally: an
        // unchanged reading from last time usually means the gauge
        // wasn't actually rechecked (just re-typed from memory), which
        // used to silently zero out that shift's Diesel Consumed
        // figure — see loadDgOperationsData's header comment for the
        // actual incident this caused.
        if (/diesel level before top up/i.test(item.CheckItem)) {
          const last = lastReadingCache[itemId];
          if (last && val === last.value) {
            pendingResults[itemId] = { result: String(val), remarks: `Recorded: ${val}${unit}`, numericValue: val, outlierFlag: true, outlierConfirmed: false };
            if (confirmWrap) { confirmWrap.classList.remove('hidden'); if (confirmCb) confirmCb.checked = false; }
            if (statusEl) {
              statusEl.innerHTML = `⚠️ This is the SAME as the last recorded reading (${last.value}${unit} on ${formatDate(last.timestamp)}) — please recheck the gauge rather than re-entering the same number from memory.`;
              statusEl.style.color = '#b3261e';
            }
            saveDraftDebounced();
            return;
          }
          // Deliberately does NOT run this reading through the generic
          // ±20%-of-TypicalValue applyOutlierGuard below. That check
          // assumes a value normally hovers near one typical number —
          // true for something like an oil pressure gauge, but diesel
          // level is measured every single shift now and is SUPPOSED to
          // swing across the whole range every top-up cycle (high right
          // after a top-up, all the way down toward 0% right before the
          // next one). Comparing it against a fixed "typical" percentage
          // would flag that entirely normal low end every time — see the
          // "same as last reading" check just above instead, which
          // still catches a genuinely stale/un-rechecked entry without
          // caring what the actual level is.
          const remarks = `Recorded: ${val}${unit}`;
          pendingResults[itemId] = { result: String(val), remarks, numericValue: val };
          if (confirmWrap) { confirmWrap.classList.add('hidden'); if (confirmCb) confirmCb.checked = false; }
          if (statusEl) { statusEl.textContent = remarks; statusEl.style.color = 'inherit'; }
          saveDraftDebounced();
          return;
        }
        const remarks = `Recorded: ${val}${unit}`;
        const isOutlier = applyOutlierGuard(String(val), remarks);
        if (statusEl) {
          statusEl.textContent = isOutlier ? `⚠️ ${remarks} — this looks far outside the usual range. Please recheck the value.` : remarks;
          statusEl.style.color = isOutlier ? '#b3261e' : 'inherit';
        }
        saveDraftDebounced();
        return;
      }
      const threshold = parseFloat(item.FailThreshold);
      const isFail = item.FailDirection === 'above' ? val > threshold : val < threshold;
      const result = isFail ? 'Fail' : 'Pass';
      const remarks = `Entered: ${val}${unit} (fails if ${item.FailDirection === 'above' ? 'above' : 'below'} ${threshold}${unit})`;
      const isOutlier = applyOutlierGuard(result, remarks);
      if (statusEl) {
        if (isOutlier) {
          statusEl.textContent = `⚠️ ${(isFail ? 'Fail — ' : 'Pass — ') + remarks} — this looks far outside the usual range. Please recheck the value.`;
          statusEl.style.color = '#b3261e';
        } else {
          statusEl.textContent = (isFail ? '✕ Fail — ' : '✓ Pass — ') + remarks;
          statusEl.style.color = isFail ? '#b3261e' : 'green';
        }
      }
      saveDraftDebounced();
    }

    listEl.addEventListener('input', (e) => {
      const itemId = e.target.dataset.itemId;
      if (!itemId) return;
      if (e.target.classList.contains('hs-assetlist-input')) {
        const idx = parseInt(e.target.dataset.idx, 10);
        if (pendingResults[itemId] && pendingResults[itemId].entries) pendingResults[itemId].entries[idx] = e.target.value;
        saveDraftDebounced();
        return; // no re-render — would steal focus mid-typing, same reasoning as Numeric
      }
      if (e.target.classList.contains('hs-photoloc-input')) {
        pendingResults[itemId] = Object.assign({}, pendingResults[itemId], { locationText: e.target.value });
        saveDraftDebounced();
        return; // no re-render — would steal focus mid-typing
      }
      if (e.target.classList.contains('hs-remarks-input')) {
        pendingResults[itemId] = Object.assign({}, pendingResults[itemId], { remarks: e.target.value });
        saveDraftDebounced();
      } else if (e.target.classList.contains('hs-text-input')) {
        pendingResults[itemId] = { result: e.target.value };
        saveDraftDebounced();
      } else if (e.target.classList.contains('hs-numeric-input')) {
        const item = items.find(i => i.ItemID === itemId);
        const statusEl = listEl.querySelector(`.hs-numeric-status[data-item-id="${itemId}"]`);
        applyNumericEntry(itemId, item, parseFloat(e.target.value), statusEl);
      } else if (e.target.classList.contains('hs-numeric-hours-input') || e.target.classList.contains('hs-numeric-minutes-input')) {
        // ADDED Sept 2026, per explicit instruction — the split
        // Hours/Minutes entry for "Cumulated running hours" style items
        // (see renderItemRow). Whichever of the two boxes just fired
        // this event, read BOTH (they share data-item-id) and combine
        // into the same decimal-hours value the rest of the pipeline
        // has always expected — this is purely an entry-UI change, not
        // a storage or calculation change. Built specifically to make
        // the typo that caused a real incorrect entry (meant "1921.19",
        // typed "192119", losing the decimal point) structurally
        // impossible: there's no single box left where a missing
        // decimal point can silently turn 19 minutes into 19000 hours.
        // IMPORTANT — combine as hours + minutes/100 (the Minutes box
        // maps straight onto the two digits after the decimal point),
        // NOT minutes/60. Hours=1921 / Minutes=19 must produce 1921.19,
        // matching the "1920.08"-style figures already in this sheet —
        // real 60-based clock-minute math would wrongly give 1921.32.
        const item = items.find(i => i.ItemID === itemId);
        const statusEl = listEl.querySelector(`.hs-numeric-status[data-item-id="${itemId}"]`);
        const hoursEl = listEl.querySelector(`.hs-numeric-hours-input[data-item-id="${itemId}"]`);
        const minutesEl = listEl.querySelector(`.hs-numeric-minutes-input[data-item-id="${itemId}"]`);
        const hoursNum = hoursEl ? parseFloat(hoursEl.value) : NaN;
        const minutesNum = minutesEl ? parseFloat(minutesEl.value) : NaN;
        if (isNaN(hoursNum) || isNaN(minutesNum)) {
          // Either box still blank/invalid — not a complete value yet,
          // same as the single-box field treating an unparsable string
          // as "nothing entered".
          pendingResults[itemId] = {};
          if (statusEl) statusEl.textContent = '';
          return;
        }
        if (hoursNum < 0) {
          if (statusEl) { statusEl.textContent = 'Hours can\'t be negative.'; statusEl.style.color = '#b3261e'; }
          return;
        }
        if (minutesNum < 0 || minutesNum >= 60) {
          if (statusEl) { statusEl.textContent = 'Minutes must be between 0 and 59.99.'; statusEl.style.color = '#b3261e'; }
          return;
        }
        const combinedVal = Math.round((hoursNum + minutesNum / 100) * 100) / 100;
        applyNumericEntry(itemId, item, combinedVal, statusEl);
      }
    });

    listEl.addEventListener('change', (e) => {
      if (e.target.classList.contains('hs-dropdown-input')) {
        pendingResults[e.target.dataset.itemId] = { result: e.target.value };
      } else if (e.target.classList.contains('hs-outlier-confirm-cb')) {
        const itemId = e.target.dataset.itemId;
        if (pendingResults[itemId]) pendingResults[itemId].outlierConfirmed = e.target.checked;
      }
      saveDraft();
    });
  }

  // ───────────────────────────────────────────────────────────
  // SUBMIT — writes the Log + ItemResults rows, then auto-creates a
  // Daily Ops task (assigned to Facility Manager) for every Fail.
  // ───────────────────────────────────────────────────────────
  let isSubmittingChecklist = false;
  async function submitChecklist(container, items, isFloorWise) {
    if (isSubmittingChecklist) return;
    const errEl = container.querySelector('#hs-form-error');
    // Guard against racing an in-flight photo upload (started by
    // hs-photo-capture above, which now uploads immediately on capture)
    // — wait for it rather than either submitting without that photo or
    // uploading it twice.
    if (items.some(i => pendingResults[i.ItemID]?.photoUploading)) {
      errEl.textContent = 'A photo is still uploading — please wait a moment and try again.';
      return;
    }
    const isShiftBased = currentTemplate.ShiftBased === 'TRUE' || currentTemplate.ShiftBased === 'true';
    const isRoundBased = currentTemplate.RoundBased === 'TRUE' || currentTemplate.RoundBased === 'true';
    // Authoritative re-check right before writing — the shift/floor-
    // selection screen already hides an already-done shift/floor, but
    // re-verify here in case of a stale cache or two tabs racing each
    // other. FloorWise templates check per-floor (via AssetName on the
    // log row) instead of per-template, since a different floor is a
    // legitimate separate submission on the same day.
    if (isFloorWise) {
      if (hasSubmittedTodayForFloor(currentTemplate.TemplateID, currentFloor)) {
        errEl.textContent = `${currentFloor} has already been submitted today for this checklist.`;
        return;
      }
    } else if (hasSubmittedToday(currentTemplate.TemplateID, (isShiftBased || isRoundBased) ? currentShift : null, currentScan.assetId)) {
      errEl.textContent = (isShiftBased || isRoundBased)
        ? `${shiftLabel(currentShift)} has already been submitted today for this checklist.`
        : 'This checklist has already been submitted today.';
      return;
    }
    if (isShiftBased && !isWithinShiftWindow(currentShift, new Date())) {
      errEl.textContent = `${shiftLabel(currentShift)} shift can only be logged between ${shiftWindowLabel(currentShift)}.`;
      return;
    }
    if (isRoundBased && !isWithinRoundWindow(currentShift, new Date())) {
      errEl.textContent = `${shiftLabel(currentShift)} can only be logged between ${roundWindowLabel(currentShift)}.`;
      return;
    }
    if (!pendingPerformedBy || !pendingPerformedBy.trim()) {
      errEl.textContent = 'Please enter who performed this checklist.';
      return;
    }
    // Items marked Required=FALSE (e.g. Vacuum Cleaning / Back Wash —
    // shown every day but only actually done every other day) don't
    // block submission when left blank, and a blank answer never
    // counts as a Fail for them. ("Diesel Level Before Top Up" used to
    // be force-required here regardless of its own Required column —
    // removed 26-Aug-2026 along with its force-include above, since it
    // no longer appears on this form at all.)
    const missing = items.filter(i =>
      (i.InputType === 'PassFail' || i.InputType === 'Numeric') &&
      !(i.Required === 'FALSE' || i.Required === 'false') &&
      isItemDueToday(i) &&
      !pendingResults[i.ItemID]?.result
    );
    if (missing.length) {
      errEl.textContent = `Please mark Pass or Fail for: ${missing.map(i => i.CheckItem).join(', ')}`;
      return;
    }
    const failedWithoutRemarks = items.filter(i => pendingResults[i.ItemID]?.result === 'Fail' && !pendingResults[i.ItemID]?.remarks?.trim());
    if (failedWithoutRemarks.length) {
      errEl.textContent = `Please add remarks for the failed item(s): ${failedWithoutRemarks.map(i => i.CheckItem).join(', ')}`;
      return;
    }
    const belowLastReading = items.filter(i => pendingResults[i.ItemID]?.belowLastReading);
    if (belowLastReading.length) {
      errEl.textContent = `${belowLastReading.map(i => i.CheckItem).join(', ')}: entered value is lower than the last recorded reading. Please correct it before submitting.`;
      return;
    }
    const unconfirmedOutliers = items.filter(i => pendingResults[i.ItemID]?.outlierFlag && !pendingResults[i.ItemID]?.outlierConfirmed);
    if (unconfirmedOutliers.length) {
      errEl.textContent = `${unconfirmedOutliers.map(i => i.CheckItem).join(', ')}: this reading looks far outside the usual range. Please recheck the value, or tick "I've rechecked" to confirm and continue.`;
      return;
    }
    const requiresOverallNotes = currentTemplate.RequireOverallNotes === 'TRUE' || currentTemplate.RequireOverallNotes === 'true';
    if (requiresOverallNotes) {
      const notesEl = container.querySelector('#hs-overall-notes');
      if (!notesEl || !notesEl.value.trim()) {
        errEl.textContent = 'Please add Overall Notes for this check.';
        return;
      }
    }
    errEl.textContent = '';
    isSubmittingChecklist = true;
    const submitBtn = container.querySelector('#hs-submit-btn');
    submitBtn.disabled = true;
    submitBtn.textContent = 'Submitting…';

    try {
      const performedBy = pendingPerformedBy.trim();
      const notesEl = container.querySelector('#hs-overall-notes'); // absent for Daily — see End of Shift Report instead
      const notes = notesEl ? notesEl.value.trim() : '';
      const now = new Date().toISOString();

      const existingLogRows = await MVOA.sheetsRead(MVOA.TABS.hsLog);
      const existingLogIds = existingLogRows.slice(1).map(r => r[0]).filter(Boolean);
      const logId = MVOA.nextId('HSLOG', existingLogIds);

      // Photo / PhotoLocation — Security's Daily Rounds. Never blocks
      // submission (a round can genuinely happen without every location
      // reached), but per Note 3 a missing photo IS a Fail, same as any
      // other failed check. The actual upload no longer happens here —
      // each photo is uploaded to Drive immediately when captured (see
      // hs-photo-capture above), specifically so it's never at risk of
      // being lost between capture and this final submit step. This
      // loop just finalizes result/remarks in the exact shape the
      // generic result-row serialization below already expects, using
      // whatever photoUrl capture already produced.
      for (const item of items) {
        if (item.InputType !== 'Photo' && item.InputType !== 'PhotoLocation') continue;
        const r = pendingResults[item.ItemID] || {};
        const needsLocation = item.InputType === 'PhotoLocation';
        const missingLocation = needsLocation && !(r.locationText || '').trim();
        if (!r.photoUrl) {
          pendingResults[item.ItemID] = Object.assign({}, r, { result: 'Fail', remarks: missingLocation ? 'No photo captured and no location entered.' : 'No photo captured.' });
          continue;
        }
        if (missingLocation) {
          pendingResults[item.ItemID] = Object.assign({}, r, { result: 'Fail', remarks: 'Photo captured but no location entered.' });
          continue;
        }
        // Time: <ISO> records the moment THIS photo was actually taken
        // (see the hs-photo-capture handler above) — separate from
        // this log row's own Timestamp, which is when the whole round
        // (all locations) was finally submitted. Falls back to "now" on
        // the off chance capturedAt didn't get set (e.g. an old
        // in-flight pendingResults from before this existed).
        const capturedAt = r.capturedAt || new Date().toISOString();
        pendingResults[item.ItemID] = Object.assign({}, r, {
          result: 'Pass',
          remarks: needsLocation ? `Location: ${r.locationText.trim()} | Photo: ${r.photoUrl} | Time: ${capturedAt}` : `Photo: ${r.photoUrl} | Time: ${capturedAt}`
        });
      }

      const anyFail = items.some(i => pendingResults[i.ItemID]?.result === 'Fail') ||
        items.some(i => i.InputType === 'AssetList' && (pendingResults[i.ItemID]?.entries || []).some(v => v && v.trim()));
      const logRow = LOG_COLS.map(c => ({
        LogID: logId, TemplateID: currentTemplate.TemplateID, PerformedBy: performedBy,
        Timestamp: now, Shift: currentShift || '', Status: anyFail ? 'Flagged' : 'Submitted', Notes: notes,
        // Carries which physical instance this log belongs to, for
        // categories with multiple scannable units sharing one template
        // (e.g. 18 Distribution Panels) — blank for single-instance
        // categories (DG Set etc.), same as always. FloorWise templates
        // (e.g. Club House Monthly) reuse this same column to carry which
        // floor this particular log row covers, since a FloorWise
        // template is never also a multi-asset QR-scanned one.
        AssetID: currentScan.assetId || '', AssetName: isFloorWise ? currentFloor : (currentScan.assetName || '')
      })[c]);
      await MVOA.sheetsAppend(MVOA.TABS.hsLog, logRow);

      const existingResultRows = await MVOA.sheetsRead(MVOA.TABS.hsItemResults);
      const existingResultIds = existingResultRows.slice(1).map(r => r[0]).filter(Boolean);
      let nextResultNum = 1;
      existingResultIds.forEach(id => {
        const m = String(id).match(/^HSRES-(\d+)$/);
        if (m) nextResultNum = Math.max(nextResultNum, parseInt(m[1], 10) + 1);
      });
      const resultRows = items.map((item, i) => {
        const r = pendingResults[item.ItemID] || {};
        const resultId = 'HSRES-' + String(nextResultNum + i).padStart(5, '0');
        let resultValue, remarksValue;
        if (item.InputType === 'AssetList') {
          resultValue = (r.entries || []).filter(v => v && v.trim()).join('; ');
          remarksValue = '';
        } else {
          resultValue = r.result || '';
          remarksValue = r.remarks || '';
          // Confirmed-outlier marker — carried in Remarks so the Monthly
          // Report (and anything else reading this row) can tell a
          // "technician double-checked and it's really this value" entry
          // apart from an ordinary Pass/Fail, without a new results column.
          if (r.outlierFlag && r.outlierConfirmed) remarksValue += ' [RECHECK-CONFIRMED]';
        }
        return RESULT_COLS.map(c => ({ ResultID: resultId, LogID: logId, ItemID: item.ItemID, Result: resultValue, Remarks: remarksValue })[c]);
      });
      if (resultRows.length) await MVOA.sheetsAppendMany(MVOA.TABS.hsItemResults, resultRows);

      // Auto-flag: one Daily Ops task per failed item
      const failedItems = items.filter(i => pendingResults[i.ItemID]?.result === 'Fail');
      for (const item of failedItems) {
        try {
          await createOpsTaskSerial({
            categoryName: effectiveFailTaskCategory(currentTemplate, currentScan.qrTarget),
            title: `Plant Rounds: ${item.CheckItem} failed — ${categoryLabel(currentScan.qrTarget)}`,
            description: `Requirement: ${item.Requirement || '—'}\nRemarks: ${pendingResults[item.ItemID].remarks}\nLogged by ${performedBy} on ${formatDate(now)} (Plant Rounds log ${logId}).`,
            assigneeTitle: 'Facility Manager',
            priority: 'Urgent',
            createdBy: performedBy
          });
        } catch (e) {
          // Non-critical to the checklist submission itself, but surface it —
          // silently losing a safety-critical auto-flag would be worse than a visible error.
          errEl.textContent = `Checklist saved, but couldn't auto-create a task for "${item.CheckItem}": ${e.message}`;
        }
      }

      // Auto-flag: one Daily Ops task PER CONFIRMED-OUTLIER reading —
      // technician typed a value far outside the usual range and
      // explicitly confirmed it anyway, so it's not a Fail (may not even
      // cross the item's own threshold, e.g. 32bar isn't "below 3.2bar")
      // but still needs a second look. Always routed to Maintenance
      // regardless of the section's normal FailTaskCategory, since this
      // is "please recheck this reading," not a functional failure.
      // The "Diesel Level Before Top Up" exclusion this comment used to
      // describe (turning off just the recheck-task auto-flag for that
      // one item, 19-Aug-2026) is now MOOT: as of 26-Aug-2026 that item
      // is force-excluded from the form entirely (see
      // renderChecklistForm), so it can never appear in `items` here or
      // carry an outlierFlag in the first place — silencing the
      // recheck task turned out to be exactly how technicians entering
      // a stale 0% every shift went unnoticed until it zeroed out real
      // Diesel Consumed figures (see loadDgOperationsData's header
      // comment for the full incident). The regex below is left as a
      // harmless no-op rather than removed, in case this item — or the
      // recheck-suppression policy — ever comes back.
      const outlierItems = items.filter(i => pendingResults[i.ItemID]?.outlierFlag && pendingResults[i.ItemID]?.outlierConfirmed
        && !/diesel level before top up/i.test(i.CheckItem));
      for (const item of outlierItems) {
        try {
          await createOpsTaskSerial({
            categoryName: 'Maintenance',
            title: `Plant Rounds: ${item.CheckItem} reading needs recheck — ${categoryLabel(currentScan.qrTarget)}`,
            description: `Requirement: ${item.Requirement || '—'}\nRemarks: ${pendingResults[item.ItemID].remarks}\nEntered value was outside the usual ±20% range and confirmed anyway by the technician.\nLogged by ${performedBy} on ${formatDate(now)} (Plant Rounds log ${logId}).`,
            assigneeTitle: 'Facility Manager',
            priority: 'Medium',
            createdBy: performedBy
          });
        } catch (e) {
          errEl.textContent = `Checklist saved, but couldn't auto-create a recheck task for "${item.CheckItem}": ${e.message}`;
        }
      }

      // Auto-flag: one Daily Ops task PER REPORTED LIGHT for AssetList
      // items — not one bundled task, so each light is independently
      // trackable through to closure. But if that light already has an
      // OPEN task from a previous night (repair can take days), don't
      // create a duplicate — the existing task already tracks it. The
      // checklist submission itself (this log entry) is still fully
      // recorded either way, so History/Monthly Report always show
      // every night's report regardless of whether a new task fired.
      const assetListItems = items.filter(i => i.InputType === 'AssetList');
      if (assetListItems.length) {
        const opsTaskRows = await MVOA.sheetsRead(MVOA.TABS.opsTasks);
        const hasOpenTaskFor = (assetCode) => opsTaskRows.slice(1).some(r =>
          (r[OPS_TASK_COL_IDX.Title] || '').indexOf(assetCode) !== -1 && r[OPS_TASK_COL_IDX.Status] === 'Open'
        );
        for (const item of assetListItems) {
          const entries = (pendingResults[item.ItemID]?.entries || []).filter(v => v && v.trim());
          for (const assetCode of entries) {
            if (hasOpenTaskFor(assetCode)) continue; // still-open task from an earlier night already tracks this light
            try {
              await createOpsTaskSerial({
                categoryName: effectiveFailTaskCategory(currentTemplate, currentScan.qrTarget),
                title: `Plant Rounds: ${item.CheckItem} — ${assetCode}`,
                description: `Reported not working by ${performedBy} on ${formatDate(now)} (Plant Rounds log ${logId}).`,
                assigneeTitle: 'Facility Manager',
                priority: 'Urgent',
                createdBy: performedBy
              });
            } catch (e) {
              errEl.textContent = `Checklist saved, but couldn't auto-create a task for "${assetCode}": ${e.message}`;
            }
          }
        }
      }

      clearDraft(currentTemplate.TemplateID, currentFloor || currentShift); // round is fully saved now — no reason to keep the in-progress copy around
      await loadAll(); // refresh due-status cache for the next scan/floor
      if (isFloorWise) {
        // Back to the floor picker (not out to the scan screen) — that
        // floor now shows as submitted, and the technician can carry
        // straight on to the next floor without re-scanning.
        currentFloor = ''; pendingResults = {};
        renderChecklistForm(container);
      } else if (categoryHasMultipleAssets(currentScan.qrTarget)) {
        // Multi-asset category (e.g. 18 individually-scanned Distribution
        // Panels) — force a fresh scan before the next checklist instead
        // of silently carrying the just-submitted panel's identity
        // forward. See renderScanNextAssetPrompt's comment for the bug.
        const qrTarget = currentScan.qrTarget;
        const lastAssetLabel = currentScan.assetName;
        currentTemplate = null; currentShift = ''; pendingResults = {}; currentScan = null;
        renderScanNextAssetPrompt(container, qrTarget, lastAssetLabel);
      } else {
        currentTemplate = null; currentShift = ''; pendingResults = {};
        renderScanResult(container);
      }
    } catch (e) {
      errEl.textContent = 'Could not submit: ' + e.message;
      submitBtn.disabled = false;
      submitBtn.textContent = 'Submit Checklist';
    }
    isSubmittingChecklist = false;
  }

  // ───────────────────────────────────────────────────────────
  // Shared helpers for the reports below
  // ───────────────────────────────────────────────────────────
  async function loadItemResults() {
    const rows = await MVOA.sheetsRead(MVOA.TABS.hsItemResults);
    return rowsToObjs(rows, RESULT_COLS);
  }

  // OpsTasks column indexes — must match OPS_TASK_COLS in shared.js.
  // Read directly by index rather than pulling in module-ops.js's own
  // column list, since modules don't share internals with each other.
  const OPS_TASK_COL_IDX = { Title: 1, Description: 2, CreatedDate: 7, Status: 9, ComplianceComment: 10, ClosedDate: 12, ClosedBy: 13 };

  // Both Failed Items Log and Task Resolution are derived from actual
  // AUTO-CREATED TASKS (found via the "(Plant Rounds log LOGID)" marker
  // every createOpsTask call embeds), not from checklist Results
  // directly. This is what makes AssetList items (street lights) show
  // up correctly — their Result is a joined list of codes, never
  // literally "Fail" — and it's also what keeps a still-unresolved
  // light from duplicating across reports on repeat nights: since a
  // repeat night skips creating a new task (handled in
  // submitChecklist), there's simply no new task-event for these
  // reports to pick up, so nothing duplicates. PassFail/Numeric Fails
  // still create one task per Fail per submission, same as always.
  async function loadPlantRoundsFlaggedTasks() {
    const rows = await MVOA.sheetsRead(MVOA.TABS.opsTasks);
    return rows.slice(1).map(r => {
      const desc = r[OPS_TASK_COL_IDX.Description] || '';
      const m = desc.match(/\(Plant Rounds log (HSLOG-\d+)\)/);
      if (!m) return null;
      const logId = m[1];
      const log = logsCache.find(l => l.LogID === logId);
      const template = log ? templateById(log.TemplateID) : null;
      return {
        logId, log, template,
        item: (r[OPS_TASK_COL_IDX.Title] || '').replace(/^Plant Rounds:\s*/, ''),
        status: r[OPS_TASK_COL_IDX.Status] || '',
        createdDate: r[OPS_TASK_COL_IDX.CreatedDate] || '',
        closedBy: r[OPS_TASK_COL_IDX.ClosedBy] || '',
        closedDate: r[OPS_TASK_COL_IDX.ClosedDate] || ''
      };
    }).filter(Boolean);
  }

  // ───────────────────────────────────────────────────────────
  // FAILED ITEMS LOG
  // ───────────────────────────────────────────────────────────
  let failedItemsFilter = 'all';
  async function renderFailedItemsReport(container) {
    container.innerHTML = `
      <div class="mvoa-row" style="margin-bottom:10px;">
        <button id="hs-back-reports" class="btn-secondary">← Reports</button>
        <strong>❌ Failed Items Log</strong>
        <button id="hs-failed-pdf" class="btn-secondary">🖨 Print to PDF</button>
      </div>
      <div class="ops-tabs" style="margin-bottom:10px;">
        <button data-filter="all" class="ops-tab-btn ${failedItemsFilter==='all'?'active':''}">All</button>
        ${categoriesCache.map(c => `<button data-filter="${c.CategoryKey}" class="ops-tab-btn ${failedItemsFilter===c.CategoryKey?'active':''}">${escapeHtml(c.Label)}</button>`).join('')}
      </div>
      <div id="hs-failed-list"><p class="muted">Loading…</p></div>
    `;
    container.querySelector('#hs-back-reports').addEventListener('click', () => renderReportsMenu(container));
    container.querySelectorAll('.ops-tab-btn[data-filter]').forEach(btn => {
      btn.addEventListener('click', () => { failedItemsFilter = btn.dataset.filter; renderFailedItemsReport(container); });
    });

    const listEl = container.querySelector('#hs-failed-list');
    let flagged;
    try {
      flagged = await loadPlantRoundsFlaggedTasks();
    } catch (e) {
      listEl.innerHTML = `<p class="error-text">Could not load: ${e.message}</p>`;
      return;
    }
    const fails = flagged
      .filter(x => failedItemsFilter === 'all' || (x.template && x.template.QRTarget === failedItemsFilter))
      .sort((a, b) => (b.createdDate || '').localeCompare(a.createdDate || ''));

    listEl.innerHTML = fails.length ? fails.map(x => `
      <div class="mvoa-list-item">
        <div class="mvoa-row">
          <strong>${escapeHtml(x.item)}</strong>
          ${MVOA.statusBadgeHtml('Critical')}
        </div>
        <p class="muted" style="margin:4px 0;font-size:0.8rem;">${x.template ? escapeHtml(categoryLabel(x.template.QRTarget) + ' — ' + FREQUENCY_LABEL[x.template.Frequency]) : ''} · ${x.log ? escapeHtml(x.log.PerformedBy) + ' · ' : ''}${formatDate(x.createdDate)}</p>
      </div>
    `).join('') : '<p class="muted">No failed items found.</p>';
    container.querySelector('#hs-failed-pdf').addEventListener('click', () => {
      const pdfRows = fails.map(x => ({
        Item: x.item,
        Category: x.template ? categoryLabel(x.template.QRTarget) : '', Frequency: x.template ? FREQUENCY_LABEL[x.template.Frequency] : '',
        PerformedBy: x.log ? x.log.PerformedBy : '', Timestamp: formatDate(x.createdDate)
      }));
      printTablePdf('Failed Items Log', ['Item', 'Category', 'Frequency', 'PerformedBy', 'Timestamp'], pdfRows);
    });
  }

  // ───────────────────────────────────────────────────────────
  // AUTO-FLAGGED TASK RESOLUTION
  // ───────────────────────────────────────────────────────────
  let taskResolutionFilter = 'all'; // 'all' | 'Open' | 'Approved'
  async function renderTaskResolutionReport(container) {
    container.innerHTML = `
      <div class="mvoa-row" style="margin-bottom:10px;">
        <button id="hs-back-reports" class="btn-secondary">← Reports</button>
        <strong>🔗 Auto-Flagged Task Resolution</strong>
        <button id="hs-task-res-pdf" class="btn-secondary">🖨 Print to PDF</button>
      </div>
      <div class="card" style="max-width:260px;margin:0 0 12px 0;">
        <label>Status
          <select id="hs-task-res-filter">
            <option value="all" ${taskResolutionFilter==='all'?'selected':''}>All</option>
            <option value="Open" ${taskResolutionFilter==='Open'?'selected':''}>Open</option>
            <option value="Approved" ${taskResolutionFilter==='Approved'?'selected':''}>Approved</option>
          </select>
        </label>
      </div>
      <div id="hs-task-res-list"><p class="muted">Loading…</p></div>
    `;
    container.querySelector('#hs-back-reports').addEventListener('click', () => renderReportsMenu(container));
    container.querySelector('#hs-task-res-filter').addEventListener('change', (e) => {
      taskResolutionFilter = e.target.value;
      renderTaskResolutionReport(container);
    });

    const listEl = container.querySelector('#hs-task-res-list');
    let flagged;
    try {
      flagged = await loadPlantRoundsFlaggedTasks();
    } catch (e) {
      listEl.innerHTML = `<p class="error-text">Could not load: ${e.message}</p>`;
      return;
    }
    flagged = flagged
      .map(x => Object.assign({}, x, { bucket: x.status === 'Closed' ? 'Approved' : 'Open' }))
      .filter(x => taskResolutionFilter === 'all' || x.bucket === taskResolutionFilter)
      .sort((a, b) => (b.createdDate || '').localeCompare(a.createdDate || ''));

    listEl.innerHTML = flagged.length ? flagged.map(x => `
        <div class="mvoa-list-item">
          <div class="mvoa-row">
            <strong>${escapeHtml(x.item)}</strong>
            ${x.bucket === 'Approved' ? MVOA.statusBadgeHtml('Approved') : MVOA.statusBadgeHtml('Critical').replace('Critical', 'Open')}
          </div>
          <p class="muted" style="margin:4px 0;font-size:0.8rem;">${formatDate(x.createdDate)}</p>
          ${x.bucket === 'Approved' ? `<p class="muted" style="font-size:0.8rem;">Closed by ${escapeHtml(x.closedBy)} · ${formatDate(x.closedDate)}</p>` : ''}
        </div>
    `).join('') : '<p class="muted">No flagged items found.</p>';
    container.querySelector('#hs-task-res-pdf').addEventListener('click', () => {
      const pdfRows = flagged.map(x => ({
        Item: x.item, LoggedAt: formatDate(x.createdDate), TaskStatus: x.bucket,
        ClosedBy: x.bucket === 'Approved' ? x.closedBy : '', ClosedDate: x.bucket === 'Approved' ? formatDate(x.closedDate) : ''
      }));
      printTablePdf('Auto-Flagged Task Resolution', ['Item', 'LoggedAt', 'TaskStatus', 'ClosedBy', 'ClosedDate'], pdfRows);
    });
  }

  // ───────────────────────────────────────────────────────────
  // AUTO-CLOSE ACTIVITY — every OpsTask the system closed on its own
  // (via MVOA.autoCloseOpsTasks, see the overdue-checklist / weekly
  // In/Out / weekly item compliance checks above), for reviewing that
  // the auto-close logic is actually making the right call. Deliberately
  // its OWN report rather than folded into Auto-Flagged Task Resolution
  // above — that one only picks up tickets carrying a "(Plant Rounds log
  // HSLOG-...)" marker in their Description, which the auto-closable
  // ticket types never had to begin with. Identified purely by ClosedBy
  // = the fixed system string autoCloseOpsTasks always writes — nothing
  // else ever writes that exact value, so this can't accidentally pick
  // up a human's own close.
  // ───────────────────────────────────────────────────────────
  const AUTO_CLOSE_ACTOR = 'System (Plant Rounds — auto-close)';
  async function loadAutoClosedOpsTasks() {
    const rows = await MVOA.sheetsRead(MVOA.TABS.opsTasks);
    return rows.slice(1)
      .filter(r => (r[OPS_TASK_COL_IDX.ClosedBy] || '') === AUTO_CLOSE_ACTOR)
      .map(r => ({
        title: (r[OPS_TASK_COL_IDX.Title] || '').replace(/^Plant Rounds:\s*/, ''),
        // Strip the "Auto-closed by system: " prefix back off for
        // display — the report's own heading already makes clear
        // every row here was auto-closed, so repeating it per-row
        // would just be noise.
        resolutionNote: (r[OPS_TASK_COL_IDX.ComplianceComment] || '').replace(/^Auto-closed by system:\s*/, ''),
        createdDate: r[OPS_TASK_COL_IDX.CreatedDate] || '',
        closedDate: r[OPS_TASK_COL_IDX.ClosedDate] || ''
      }))
      .sort((a, b) => (b.closedDate || '').localeCompare(a.closedDate || ''));
  }
  async function renderAutoCloseActivityReport(container) {
    container.innerHTML = `
      <div class="mvoa-row" style="margin-bottom:10px;">
        <button id="hs-back-reports" class="btn-secondary">← Reports</button>
        <strong>✅ Auto-Close Activity</strong>
        <button id="hs-autoclose-pdf" class="btn-secondary">🖨 Print to PDF</button>
      </div>
      <p class="muted" style="margin:0 0 10px;">Tickets the system closed automatically, because the activity they flagged was later logged in Villa Complex Rounds — not because anyone hit Close. Review these to confirm they're actually correct; anything wrong can be reopened from Daily Operations.</p>
      <div id="hs-autoclose-list"><p class="muted">Loading…</p></div>
    `;
    container.querySelector('#hs-back-reports').addEventListener('click', () => renderReportsMenu(container));

    const listEl = container.querySelector('#hs-autoclose-list');
    let closed;
    try {
      closed = await loadAutoClosedOpsTasks();
    } catch (e) {
      listEl.innerHTML = `<p class="error-text">Could not load: ${e.message}</p>`;
      return;
    }
    listEl.innerHTML = closed.length ? closed.map(x => `
        <div class="mvoa-list-item">
          <div class="mvoa-row">
            <strong>${escapeHtml(x.title)}</strong>
            ${MVOA.statusBadgeHtml('Approved')}
          </div>
          <p class="muted" style="margin:4px 0;font-size:0.85rem;">${escapeHtml(x.resolutionNote)}</p>
          <p class="muted" style="margin:4px 0;font-size:0.8rem;">Raised ${formatDate(x.createdDate)} · Auto-closed ${formatDate(x.closedDate)}</p>
        </div>
    `).join('') : '<p class="muted">No tickets have been auto-closed yet.</p>';
    container.querySelector('#hs-autoclose-pdf').addEventListener('click', () => {
      const pdfRows = closed.map(x => ({
        Ticket: x.title, Reason: x.resolutionNote, Raised: formatDate(x.createdDate), AutoClosed: formatDate(x.closedDate)
      }));
      printTablePdf('Auto-Close Activity', ['Ticket', 'Reason', 'Raised', 'AutoClosed'], pdfRows);
    });
  }

  // ───────────────────────────────────────────────────────────
  // SHIFT COVERAGE (Daily templates only)
  // ───────────────────────────────────────────────────────────
  function renderShiftCoverageReport(container) {
    const dailyTemplates = templatesCache.filter(t => t.Frequency === 'Daily' && (t.ShiftBased === 'TRUE' || t.ShiftBased === 'true'));
    const today = new Date(); today.setHours(0, 0, 0, 0);
    const days = [];
    for (let i = 6; i >= 0; i--) {
      const d = new Date(today); d.setDate(d.getDate() - i);
      days.push(d);
    }
    function loggedShifts(templateId, day) {
      const set = new Set();
      const dayStr = day.toDateString();
      logsCache.filter(l => l.TemplateID === templateId && shiftDayBucket(l.Timestamp, l.Shift) === dayStr)
        .forEach(l => {
          if (l.Shift === '2nd3rd') { set.add('2nd'); set.add('3rd'); }
          else if (l.Shift) set.add(l.Shift);
        });
      return set;
    }
    container.innerHTML = `
      <div class="mvoa-row" style="margin-bottom:10px;">
        <button id="hs-back-reports" class="btn-secondary">← Reports</button>
        <strong>🕐 Shift Coverage — Last 7 Days</strong>
        <button id="hs-shift-pdf" class="btn-secondary">🖨 Print to PDF</button>
      </div>
      <div id="hs-shift-tables"></div>
    `;
    container.querySelector('#hs-back-reports').addEventListener('click', () => renderReportsMenu(container));

    const tablesEl = container.querySelector('#hs-shift-tables');
    tablesEl.innerHTML = dailyTemplates.map(t => `
      <div class="card" style="max-width:600px;margin:0 0 16px 0;">
        <h3 style="margin:0 0 10px;color:var(--mvoa-blue);">${escapeHtml(categoryLabel(t.QRTarget))}</h3>
        <div style="max-height:72vh;overflow:auto;">
          <table class="mvoa-table">
            <thead><tr><th>Date</th><th>1st</th><th>2nd</th><th>3rd</th></tr></thead>
            <tbody>
              ${days.map(d => {
                const shifts = loggedShifts(t.TemplateID, d);
                const cell = (s) => shifts.has(s) ? '<span style="color:green;">✓</span>' : '<span style="color:#b3261e;">✕</span>';
                return `<tr><td>${d.toLocaleDateString()}</td><td>${cell('1st')}</td><td>${cell('2nd')}</td><td>${cell('3rd')}</td></tr>`;
              }).join('')}
            </tbody>
          </table>
        </div>
      </div>
    `).join('');

    container.querySelector('#hs-shift-pdf').addEventListener('click', () => {
      const pdfRows = [];
      dailyTemplates.forEach(t => {
        days.forEach(d => {
          const shifts = loggedShifts(t.TemplateID, d);
          pdfRows.push({
            Category: categoryLabel(t.QRTarget), Date: d.toLocaleDateString(),
            '1st': shifts.has('1st') ? '✓' : '✕', '2nd': shifts.has('2nd') ? '✓' : '✕', '3rd': shifts.has('3rd') ? '✓' : '✕'
          });
        });
      });
      printTablePdf('Shift Coverage — Last 7 Days', ['Category', 'Date', '1st', '2nd', '3rd'], pdfRows);
    });
  }

  // ───────────────────────────────────────────────────────────
  // HISTORY
  // ───────────────────────────────────────────────────────────
  function renderHistory(container) {
    container.innerHTML = `
      <div class="mvoa-row" style="margin-bottom:10px;">
        <button id="hs-back-home" class="btn-secondary">← Back to Villa Complex Rounds</button>
        <strong>📅 Checklist History</strong>
        <button id="hs-history-pdf" class="btn-secondary">🖨 Print to PDF</button>
      </div>
      <div class="ops-tabs" style="margin-bottom:10px;">
        <button data-filter="all" class="ops-tab-btn ${historyFilter==='all'?'active':''}">All</button>
        ${categoriesCache.map(c => `<button data-filter="${c.CategoryKey}" class="ops-tab-btn ${historyFilter===c.CategoryKey?'active':''}">${escapeHtml(c.Label)}</button>`).join('')}
      </div>
      <div id="hs-history-list"></div>
    `;
    container.querySelector('#hs-back-home').addEventListener('click', () => renderHome(container));
    container.querySelectorAll('.ops-tab-btn[data-filter]').forEach(btn => {
      btn.addEventListener('click', () => { historyFilter = btn.dataset.filter; renderHistory(container); });
    });

    const listEl = container.querySelector('#hs-history-list');
    const filtered = logsCache
      .filter(l => historyFilter === 'all' || (templateById(l.TemplateID) || {}).QRTarget === historyFilter)
      .sort((a, b) => (b.Timestamp || '').localeCompare(a.Timestamp || ''));
    listEl.innerHTML = filtered.length ? filtered.map(l => logCardHtml(l)).join('') : '<p class="muted">No checklist rounds found.</p>';
    wireLogCardDrilldowns(listEl);
    container.querySelector('#hs-history-pdf').addEventListener('click', () => {
      const pdfRows = filtered.map(l => {
        const t = templateById(l.TemplateID);
        return {
          Category: t ? categoryLabel(t.QRTarget) : l.TemplateID, Frequency: t ? FREQUENCY_LABEL[t.Frequency] : '',
          PerformedBy: l.PerformedBy, Timestamp: formatDate(l.Timestamp), Shift: l.Shift ? shiftLabel(l.Shift) : '',
          Status: l.Status, Notes: l.Notes
        };
      });
      printTablePdf('Checklist History', ['Category', 'Frequency', 'PerformedBy', 'Timestamp', 'Shift', 'Status', 'Notes'], pdfRows);
    });
  }

  function escapeHtml(s) {
    return String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
  }
  function formatDate(iso) {
    if (!iso) return '';
    const d = new Date(iso);
    return isNaN(d) ? iso : d.toLocaleDateString() + ' ' + d.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
  }

  // ───────────────────────────────────────────────────────────
  // Generic Print-to-PDF, shared by every Plant Rounds report.
  // columns: array of header labels, each also used as the key into
  // each row object (so a wide table like Monthly Report can pass day
  // numbers as string keys: columns=['Item','1','2',...], rows=[{Item:
  // 'Fuel Level', '1':'Pass', '2':'Fail', ...}]).
  // ───────────────────────────────────────────────────────────
  function printTablePdf(title, columns, rows, extraHtml) {
    const win = window.open('', '_blank');
    const tableRows = rows.map(r => `<tr>${columns.map(c => `<td>${escapeHtml(String(r[c] !== undefined && r[c] !== '' && r[c] !== null ? r[c] : '—'))}</td>`).join('')}</tr>`).join('');
    win.document.write(`
      <html>
      <head>
        <title>${escapeHtml(title)}</title>
        <style>
          body { font-family: -apple-system, Arial, sans-serif; padding: 24px; color: #1f2937; }
          h1 { color: #1d4e6b; font-size: 1.3rem; margin: 0 0 4px; }
          .muted { color: #6b7280; font-size: 0.85rem; margin: 0 0 14px; padding-bottom: 12px; border-bottom: 2px solid #1d4e6b; }
          table { width: 100%; border-collapse: collapse; margin-top: 4px; }
          th, td { border: 1px solid #d3d8de; padding: 8px 10px; text-align: center; font-size: 0.8rem; white-space: nowrap; }
          /* Row-header column (Category/Zone/Item/etc.) reads as a label,
             not a value — keep it left-aligned and visually distinct from
             the centered data columns beside it. Every other column
             centered per request: short values like ✓, "Due every Monday",
             a date or a status word all read cleaner centered than ragged-left. */
          th:first-child, td:first-child { text-align: left; }
          th { background: #eaf1f6; color: #1d4e6b; font-weight: 700; text-transform: uppercase; letter-spacing: 0.03em; font-size: 0.7rem; }
          tbody tr:nth-child(even) td { background: #f7f9fb; }
          tbody tr:hover td { background: #eef3f7; }
          .back-btn {
            display: inline-block; margin-bottom: 16px; padding: 10px 18px;
            border-radius: 8px; border: none; background: #1d4e6b; color: white;
            font-size: 0.95rem; font-weight: 600; cursor: pointer;
          }
          /* A wide table (e.g. a full month of day columns) defaults to
             its natural content width under nowrap — on screen that's
             fine, it just scrolls. But the browser's print engine only
             renders whatever fits within one page's width and silently
             drops everything past that edge instead of wrapping it onto
             more pages. table-layout:fixed + width:100% forces the
             WHOLE table (all columns) to always fit the printable page
             width, no matter how many columns there are — content wraps
             inside each cell instead of anything being cut off. Suggest
             landscape + slim margins by default so there's more width
             to work with, though the fixed layout keeps everything
             printed in portrait too, just more cramped per column. */
          @media print {
            .back-btn { display: none; }
            table { table-layout: fixed; width: 100%; }
            th, td { white-space: normal; word-break: break-word; font-size: 0.62rem; padding: 4px 5px; }
            th:first-child, td:first-child { width: 110px; }
            /* Zebra striping and hover tint above rely on background-color,
               which most browsers' print engines drop unless "Background
               graphics" is checked in the print dialog — borders aren't
               affected either way, so the table still reads cleanly with
               that option left off. */
          }
          @page { size: landscape; margin: 10mm; }
        </style>
      </head>
      <body>
        <button class="back-btn" id="back-to-app-btn">&larr; Back to App</button>
        <h1>MVOA Plant Rounds — ${escapeHtml(title)}</h1>
        <p class="muted">Generated ${new Date().toLocaleString()}</p>
        <table>
          <thead><tr>${columns.map(c => `<th>${escapeHtml(c)}</th>`).join('')}</tr></thead>
          <tbody>${tableRows || `<tr><td colspan="${columns.length}">No data.</td></tr>`}</tbody>
        </table>
        ${extraHtml || ''}
        <script>
          window.onload = () => { window.print(); };
          document.getElementById('back-to-app-btn').addEventListener('click', () => {
            window.close();
            setTimeout(() => {
              document.body.innerHTML = '<p style="padding:20px;">You can close this tab/window now and return to the MVOA app in your other tab.</p>';
            }, 300);
          });
        </script>
      </body>
      </html>
    `);
    win.document.close();
  }

  return { mount };
})();
