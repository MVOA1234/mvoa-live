// ═══════════════════════════════════════════════════════════════
// MODULE: Finance Application
// Sheet tabs used: FinanceApprovalRules | FinanceRequests |
//   FinanceApprovals | FinanceRequestNotes | Roles | ExpenseSheet_<MonYY>
//   (one tab per month, created on demand — see sheetsEnsureTab)
//
// FinanceApprovalRules columns: RuleID | ExpenseCategory | BudgetStatus |
//   MinAmount | MaxAmount | InitiatedByRole | TechnicalVerificationRole |
//   AdministrativeApprover | FinancialApprover | ECApprovalRequired |
//   AGMApprovalRequired | QuorumOverride | MinimumDocs | Notes
//
// FinanceRequests columns: RequestID | RuleID | Category | BudgetStatus |
//   Amount | Vendor | Description | RequestedBy | RequestedDate |
//   RequestType | AttachmentURL_1 | AttachmentURL_2 | AttachmentURL_3 (+ AttachmentURL_4 appended at the end, Nov 2026) |
//   RequiredDocsSnapshot | Status | QuorumRequired | ECApprovalCount |
//   ClosedDate | ClosedBy | PaymentStatus | PaymentDate | PaymentRef |
//   NotifiedAt | ReminderSentAt | DisbursementStage | ExpenseTab | ExpenseRow
//
// DisbursementStage (models the real Schedule D payment-release workflow,
// which only STARTS once Status is already 'Approved' — see
// PAYMENT_PRE_APPROVAL_STAGES for the pre-approval walk that gets it
// there, which as of 27-Aug-2026 itself ends with a Treasurer stage. So a
// Payment Request now sees the Treasurer TWICE: once here in the pre-
// approval chain — before the Accountant ever sees the request — and
// again below, reviewing the Accountant's actual Expense Sheet entry.
// This second, disbursement-pipeline touchpoint works as before: Accountant
// logs the Expense Sheet entry → Treasurer reviews, possibly kicking it
// back for correction over more than one round → Treasurer's approval of
// that entry IS the formal expense-sheet sign-off → Disbursement Officer
// releases payment → Accountant's entry is updated with the Cheque/UTR
// reference):
//   '' → not yet logged as an expense (Status must be 'Approved' first)
//   'PendingTreasurer' → Accountant has logged the entry, awaiting Treasurer
//   'NeedsCorrection' → Treasurer sent it back with a query (see notes thread)
//   'PendingPayment' → Treasurer approved, awaiting Disbursement Officer
//   'Paid' → Disbursement Officer has released payment
// ExpenseTab / ExpenseRow point at the specific ExpenseSheet_<MonYY> row
// this request's entry lives in, so it can be re-read/updated in place.
//
// ExpenseSheet_<MonYY> columns (mirrors the Association's existing
// month-by-month Excel Payments sheet, unchanged so nothing about how the
// Accountant already works has to change):
//   RequestID | SlNo | Vendor | InvoiceDate | InvoiceNumber |
//   InvoicePeriodPurpose | Period | GrossAmount | GST | TDSRate | TDS |
//   LessAdd | NetAmount | NelsonCheck | LakshmanCheck | ApprovedBy |
//   PassedBy | UDNumber | Date
// ("PassedBy" is auto-filled with the Accountant's name/date whenever they
// log or re-log this entry — the preparer sign-off. "ApprovedBy" is
// auto-filled with the Treasurer's name/date when they approve the entry —
// the formal approval, same as the real paper process. UDNumber/Date are
// filled by the Disbursement Officer at the moment of payment.)
//
// FinanceApprovals columns: ApprovalID | RequestID | ApproverName |
//   ApproverRole | Stage | Decision | Comment | Timestamp
//
// FinanceRequestNotes columns: NoteID | RequestID | Author | Timestamp | Note
// (reused for the Accountant↔Treasurer clarify/correction loop too, not
// just pre-approval questions — same thread, same tab.)
//
// STATUS values on FinanceRequests: PendingApproval | Approved | Rejected
// PaymentStatus values: Unpaid | Paid (kept for simple display on "My
// Requests"; DisbursementStage above is what actually drives the workflow)
//
// Approval routing is data-driven from FinanceApprovalRules (the DoFA
// matrix), not hardcoded — see resolveRule() and the approver-matching
// helpers below. Petty Cash draws against a ₹15,000 float (see
// computeFloatBalance) via two Payment Types on "New Payment Request":
// "Petty Cash Replenishment" (tops the float back up — Secretary →
// Treasurer → Accountant logs → Treasurer reviews → Disbursement
// Officer actually pays it out) and "Petty Cash Payment" (settles a
// spend against the float — same chain, but the second Treasurer
// approval closes it straight to Paid by adjusting the float, no
// Disbursement Officer step). For spends over ₹1,000, a Secretary &
// Treasurer Approval-to-Spend (Category "Petty Cash", the internal
// PettyCashType "Expense") is required BEFORE spending, and the "Petty
// Cash Payment" Payment Request is then submitted linked to it — see
// isPettyCashExpense() and isPettyCashPaymentRequest(). Spends of
// ₹1,000 or under skip that pre-approval and go straight to a
// (LinkedSpendRequestID-less) "Petty Cash Payment" Payment Request.
// ═══════════════════════════════════════════════════════════════

MVOA.registerModule('finance', {
  label: 'Finance Application',
  icon: '💳',
  roles: ['ALL'], // TESTING: opened to all roles temporarily — revert to real roles once finalized
  init: function (container) {
    FinanceModule.mount(container);
  }
});

const FinanceModule = (function () {
  const TAB_RULES = 'FinanceApprovalRules';
  const TAB_REQUESTS = 'FinanceRequests';
  const TAB_APPROVALS = 'FinanceApprovals';
  const TAB_NOTES = 'FinanceRequestNotes';
  const TAB_ROLES = 'Roles';
  const TAB_BUDGETS = 'FinanceBudgets';
  // Budget Revision approvals get their OWN sheet, separate from
  // FinanceApprovals — bug found in testing: "My Approvals" and its
  // unread-count badge scan FinanceApprovals globally by ApproverName and
  // expect every RequestID in there to resolve to a real FinanceRequests
  // row (see renderMyApprovals / computeMyApprovalsNewNoteCounts). A
  // Budget Revision's RequestID (e.g. "BREV-0001") never appears in
  // FinanceRequests, so writing its approvals into the shared sheet made
  // it show up there as a permanently-stuck "1 new" phantom card reading
  // "Request no longer available." Same column shape (APPROVAL_COLS),
  // just a different tab so the two chains can never cross-contaminate.
  const TAB_BUDGET_APPROVALS = 'FinanceBudgetApprovals';
  // One-time-agreement registry (Schedule B contracts, Schedule C
  // utility/insurance accounts) — lets a future "Payment Request" flow
  // look up the vendor and check the agreement is still within its valid
  // dates before proceeding, instead of re-approving the spend every time.
  const TAB_CONTRACTS = 'FinanceContracts';
  const CONTRACT_EXPIRY_LEAD_DAYS = 30;
  const TAB_PAYMENT_RULES = 'FinancePaymentRules';
  const EXPENSE_TAB_PREFIX = 'ExpenseSheet_';
  // CORRECTED 27-Aug-2026 per explicit user instruction — was 7.
  const DEFAULT_QUORUM = 6;

  const RULE_COLS = ['RuleID','ExpenseCategory','BudgetStatus','MinAmount','MaxAmount',
    'InitiatedByRole','TechnicalVerificationRole','AdministrativeApprover','FinancialApprover',
    'ECApprovalRequired','AGMApprovalRequired','QuorumOverride','MinimumDocs','Notes',
    // Added after the fact, appended at the very end (matches sheet column
    // order) — distinguishes Petty Cash's two internal request types
    // (Expense / Replenishment) since they share one ExpenseCategory but
    // need different approval routing. Blank for every other category.
    'PettyCashType',
    // 'Yes' marks a category (e.g. "Online Purchase") where the ACTUAL
    // buying is done by the Disbursement Officer, who pays at the moment
    // of purchase — not a vendor who invoices the Association afterward.
    // Once such a request is fully Approved it does NOT go straight to the
    // Accountant's expense-entry queue like every other category; it goes
    // to the Disbursement Officer's "Approved — awaiting purchase" queue
    // instead (see disbursementStageOnApproval / DisbursementStage
    // 'PendingProcurement'), and only reaches the Accountant once the
    // Disbursement Officer has recorded the invoice + payment reference
    // (see submitProcurement). Must be set on EVERY FinanceApprovalRules
    // row for that category — this is looked up by RuleID, and a category
    // can have more than one row (one per amount tier).
    'ProcuredByDisbursement'];

  const REQUEST_COLS = ['RequestID','RuleID','Category','BudgetStatus','Amount','Vendor',
    'Description','RequestedBy','RequestedDate','RequestType','AttachmentURL_1','AttachmentURL_2',
    'AttachmentURL_3','RequiredDocsSnapshot','Status','QuorumRequired','ECApprovalCount',
    'ClosedDate','ClosedBy','PaymentStatus','PaymentDate','PaymentRef','NotifiedAt','ReminderSentAt',
    // Purchase Requisition fields — only populated when the requester used
    // "Fill Purchase Requisition in-app" instead of uploading FIN-F-004:
    'PR_AssetFacility','PR_Location','PR_ReasonJustification','PR_CurrentCondition',
    'PR_RiskIfDeferred','PR_ProcurementMethod','PR_ExpectedCompletionDays',
    // Schedule D payment-release workflow — see header comment.
    'DisbursementStage','ExpenseTab','ExpenseRow',
    // Tracks when the request last moved to a new stage in either chain
    // (spend-approval or payment-release) — drives the "🆕 New" indicator
    // in the Approval Queue / Payments tabs (see LS_QUEUE_SEEN/LS_PAYMENTS_SEEN)
    // and the human-readable stage text shown to the requester.
    'StageEnteredAt',
    // Blank until someone individually opens this specific stage-entry
    // (see markStageOpened) — drives the New→Open transition and the
    // per-tab counts shown in the nav bar. Shared across everyone with
    // access (not per-browser) — reset to blank every time StageEnteredAt
    // changes, since a new stage means a fresh "unopened" state.
    'StageOpenedAt',
    // Added after the fact — appended at the end (not inserted earlier in
    // the list) so existing sheet rows/columns stay correctly aligned.
    'PR_Quantity','PR_SuggestedVendor','PR_Urgency',
    // Comparative Statement (FIN-F-001) fields — only populated when the
    // requester used "Fill Comparative Statement in-app" instead of
    // uploading FIN-F-001. Matches the real form field-for-field: up to 3
    // vendor columns (Name/Amount/Delivery/Warranty/Technical Compliance/
    // Previous Performance/Payment Terms/Overall Assessment) plus a
    // recommendation. The Approvals table on the real form is NOT
    // duplicated here — the app's own approval chain covers that.
    'CS_Vendor1Name','CS_Vendor1Amount','CS_Vendor1Delivery','CS_Vendor1Warranty',
    'CS_Vendor1TechCompliance','CS_Vendor1PrevPerformance','CS_Vendor1PaymentTerms','CS_Vendor1OverallAssessment',
    'CS_Vendor2Name','CS_Vendor2Amount','CS_Vendor2Delivery','CS_Vendor2Warranty',
    'CS_Vendor2TechCompliance','CS_Vendor2PrevPerformance','CS_Vendor2PaymentTerms','CS_Vendor2OverallAssessment',
    'CS_Vendor3Name','CS_Vendor3Amount','CS_Vendor3Delivery','CS_Vendor3Warranty',
    'CS_Vendor3TechCompliance','CS_Vendor3PrevPerformance','CS_Vendor3PaymentTerms','CS_Vendor3OverallAssessment',
    'CS_RecommendedVendor','CS_RecommendationReason',
    // Which of Petty Cash's two internal request types this row is —
    // 'Expense' (deducted from the float, no disbursement) or
    // 'Replenishment' (goes to Disbursement Officer for a real payout).
    // Blank for every other category.
    'PettyCashType',
    // Schedule D "New Payment Request" fields — only populated when
    // RequestType === 'PaymentRequest'. ContractID links back to
    // FinanceContracts when the payment was made against a looked-up
    // existing agreement (blank if entered manually / no contract, e.g.
    // Salaries). PaymentStageApprovals aren't stored here — they reuse
    // the existing FinanceApprovals sheet with Stage values
    // FM/OpsHead/Secretary/Treasurer/President instead of
    // Administrative/Financial/EC/AGM. Category holds the Schedule D
    // Payment Type string directly (e.g. "AMC Payments") so every
    // existing Category-based display/report just works unchanged.
    'ContractID',
    // Shared (not per-user) tracking for the Notes thread's "new" flag —
    // same philosophy as StageOpenedAt but kept as its own field since
    // "a new note was added" and "this moved to a new approval stage"
    // are genuinely different kinds of newness and shouldn't clear each
    // other. Blank = an unread note exists (once at least one note has
    // been added); reset to blank every time a note is appended; set to
    // now the first time anyone opens the Notes thread after that.
    'NotesOpenedAt',
    // Only populated when RequestType === 'PaymentRequest' AND no
    // Contract was linked — a direct reference to the RequestID of the
    // Schedule A/B/C Approval-to-Spend request this payment is against,
    // for adhoc/one-off/CAPEX/Miscellaneous payments that never went
    // through the Contracts registry (no Work Order/AMC/agreement sitting
    // behind them). A single Approval-to-Spend can legitimately be linked
    // by more than one Payment Request over time (CAPEX installments, an
    // AMC's multiple payment cycles), so this is never "consumed" by a
    // link — just referenced.
    'LinkedSpendRequestID',
    // Only populated when this Payment Request's Amount exceeds its
    // linked Approval-to-Spend's own approved Amount (see the red flag
    // on New Payment Request) — a required, freeform explanation of why,
    // typed by the requester at submit time. Surfaced to approvers via
    // paymentReferenceLineHtml so whoever approves the payment sees the
    // reason for the overage right alongside the linked ATS reference,
    // not just a bare number mismatch.
    'OverageJustification',
    // Populated by the Disbursement Officer via submitProcurement() —
    // only used for categories flagged ProcuredByDisbursement (e.g.
    // "Online Purchase"), where they buy the item themselves and pay at
    // that moment, rather than a vendor invoicing the Association
    // afterward. ProcurementRef being set is also how treasurerApprove()
    // knows this request's payment already happened, so its approval of
    // the Expense Sheet entry should close the request straight to Paid
    // instead of routing to a separate "Release Payment" step.
    'ProcurementInvoiceURL','ProcurementBank','ProcurementRef','ProcurementDate','ProcuredBy',
    // ADDED Sept 2026 — "Disable this ATS" (Secretary/Treasurer/
    // President/Admin only, never on a PaymentRequest row): 'TRUE' once
    // someone has explicitly closed this Approval-to-Spend so it can no
    // longer be picked in the "Linked Spend Approval" dropdown on a new
    // Payment Request, and so budgetInfoFor() stops reserving its own
    // estimate and switches to the real total of its linked, Approved
    // Payment Requests. Blank (the default) = still open/active.
    // Reversible — see toggleDisableAts/isAtsDisabled. Only ever set on
    // a Schedule A/B/C request that's already Status === 'Approved';
    // meaningless (left blank) on everything else.
    'Disabled',
    // ADDED Sept 2026 — "Approve with modified amount" (see decide()'s
    // amountChange handling). Blank on every request until the FIRST
    // time an approver revises the amount at any stage — set once, to
    // whatever Amount held at that moment, and never touched again by
    // any later revision. This is the permanent record of "what was
    // originally requested," independent of how many times Amount is
    // revised afterward (Amount itself always holds the current/live
    // figure everything else — budget, ATS totals, stage badges —
    // already reads). Appended at the very end, not inserted earlier,
    // so every existing row's other columns stay correctly aligned.
    'OriginalAmount',
    // ADDED Oct 2026 — per explicit instruction: "wherever EC approval is
    // needed, the workflow does not need to move to each EC member to
    // fulfill the quorum... At the initiation itself, the initiator will
    // attach the EC approval note in the workflow. It will then follow
    // the path of admin approval and financial approval with the
    // attached note. So we will not need the min 6 approvals on the
    // workflow." A dedicated slot rather than folding into
    // AttachmentURL_1-3 — those are capped at 3 and already spoken for by
    // whatever the DoFA Matrix's MinimumDocs independently requires (e.g.
    // 3 quotations), so a 4th mandatory document for EC-requiring
    // categories would have nowhere to go. See requiresEcNote/
    // computeRequestState's comment for how this replaces the old live
    // EC-quorum stage. Blank for every category that doesn't require EC
    // approval, and for every Payment Request row (ATP has no EC concept).
    'ECApprovalNoteURL',
    // ADDED Oct 2026 — per explicit request: "in the disbursement officer
    // view for 'Release Payment', add a box for 'remarks' and 'date of
    // release of payment'." PaymentReleaseDate is the Disbursement
    // Officer's own explicit date (raw yyyy-mm-dd from the date picker,
    // same convention as ProcurementDate just above), kept separate from
    // PaymentDate — PaymentDate stays exactly what it always was (the
    // in-app timestamp of the moment the Release Payment button was
    // clicked, still relied on for month-bucketing/sorting elsewhere), so
    // nothing already reading PaymentDate needed to change. See
    // disbursePayment/markPaid for where this is written, and
    // renderRequestTrailHtml's "Payment released" step for where it's
    // shown — it also now drives the actual Expense Sheet 'Date' column
    // (see disbursePayment), which previously always auto-stamped
    // "today" regardless of when the payment was really released.
    'PaymentReleaseDate','PaymentRemarks',
    // ADDED Nov 2026 — per explicit request, spend approval AND payment
    // approval now allow up to 4 attachments (was 3). Appended at the very
    // end so every existing sheet column stays correctly aligned; blank on
    // every older row, which simply means "no 4th attachment".
    'AttachmentURL_4'];

  const APPROVAL_COLS = ['ApprovalID','RequestID','ApproverName','ApproverRole','Stage','Decision','Comment','Timestamp',
    // ADDED Sept 2026 — "Approve with modified amount". AmountAtDecision
    // is the request's Amount at the moment THIS decision was recorded
    // (before any change this same decision makes) — kept on every new
    // approval row (not just modifying ones) so an approval's own
    // history can show what it was actually decided against. Blank on
    // every approval row recorded before this feature shipped — those
    // rows simply won't show that context, which is fine, it's a
    // best-effort display detail, not something any logic depends on.
    // AmountModified ('TRUE'/blank) flags the rows that actually changed
    // the amount; ModifiedAmount is the new figure it changed to on that
    // one row. The approver's rationale for the change is stored in the
    // existing Comment column above (reused — a decision never has both
    // a rejection reason and a modification reason at once). Appended at
    // the very end so existing approval rows stay aligned.
    'AmountAtDecision','AmountModified','ModifiedAmount'];

  const NOTE_COLS = ['NoteID','RequestID','Author','Timestamp','Note'];

  // REWRITTEN 27-Aug-2026: this used to assume a fixed 8-column position
  // order (Name | Role | PIN_Hash | Phone | Email | EC_Member | Active |
  // AdminAccess) — already wrong once already (see git history / the
  // 27-Aug-2026 login-screen bug), and still fragile the same way: any
  // future reorder/insert/delete of a Roles column would silently
  // misread .Active/.Title/etc again with no error, breaking approval
  // routing. Now matches columns by the HEADER ROW'S TEXT (row 1) instead
  // — mirrors the same header-matching rewrite done in shared.js's
  // loadRoles()/writeRolesRow(). This module only ever READS Roles (all
  // writes go through shared.js), so only a read-side mapping is needed.
  //
  // ROLES_FIELD_HEADERS lists, per field, the header text(s) accepted
  // (matched case- and whitespace/underscore-insensitively). "Title" is
  // optional — the live sheet has never had a Title column.
  const ROLES_FIELD_HEADERS = {
    Name: ['name'],
    Role: ['role'],
    PIN_Hash: ['pin_hash', 'pinhash', 'pin hash'],
    Phone: ['phone'],
    Email: ['email'],
    EC_Member: ['ec_member', 'ecmember', 'ec member'],
    Active: ['active'],
    AdminAccess: ['adminaccess', 'admin_access', 'admin access'],
    Title: ['title']
  };
  const ROLES_OPTIONAL_FIELDS = ['Title'];

  function normalizeRolesHeader(h) {
    return String(h || '').trim().toLowerCase().replace(/[\s_]+/g, '');
  }

  // Builds a rowToObj-compatible cols array positioned to match the
  // ACTUAL header row — cols[realIndex] = fieldName, leaving every other
  // index a hole that rowToObj's forEach naturally skips — so rowToObj
  // below keeps working unchanged but now keys off real column positions
  // instead of assumed ones. Throws if a REQUIRED header can't be found,
  // naming exactly which one, instead of silently misreading data.
  function buildRolesCols(headerRow) {
    const normalized = (headerRow || []).map(normalizeRolesHeader);
    const cols = [];
    const missing = [];
    Object.keys(ROLES_FIELD_HEADERS).forEach(field => {
      const candidates = ROLES_FIELD_HEADERS[field].map(normalizeRolesHeader);
      const pos = normalized.findIndex(h => candidates.includes(h));
      if (pos === -1) {
        if (!ROLES_OPTIONAL_FIELDS.includes(field)) missing.push(field);
        return;
      }
      cols[pos] = field;
    });
    if (missing.length) {
      throw new Error('Roles sheet header row is missing expected column(s): ' + missing.join(', ') +
        '. Approval routing cannot work correctly until these headers exist — check row 1 of the Roles sheet.');
    }
    return cols;
  }

  // Mirrors the Association's existing month-by-month Excel Payments
  // sheet column-for-column — see header comment for the workflow this
  // drives.
  const EXPENSE_COLS = ['RequestID','SlNo','Vendor','InvoiceDate','InvoiceNumber',
    'InvoicePeriodPurpose','Period','GrossAmount','GST','TDSRate','TDS','LessAdd','NetAmount',
    'NelsonCheck','LakshmanCheck','ApprovedBy','PassedBy','UDNumber','Date',
    // Added after the fact, appended at the end — which bank account the
    // Disbursement Officer paid from, selected at the moment of release.
    'Bank',
    // ADDED Dec 2026 — the Disbursement Officer's "Remarks (optional)" from
    // the Release Payment box, now also written here (it was only ever
    // stored in FinanceRequests.PaymentRemarks before). Appended at the
    // end, so an existing month's tab just needs a "Remarks" heading in
    // the next free column (right after Bank) — no other column moves.
    'Remarks'];

  // FinanceBudgets — one row per Category × Financial Year, the source of
  // truth for "Total Budget" (this isn't derivable from anything else —
  // it's a real input the EC/Treasurer sets). "Consumed" and "Available"
  // are always computed live from FinanceRequests, never stored, so they
  // can't go stale — see budgetInfoFor().
  const BUDGET_COLS = ['BudgetID','Category','FYYear','TotalBudget','Notes'];
  // FinanceBudgetRevisions — a proposed change to an ALREADY-SET budget
  // line. Approvals for a revision reuse the existing FinanceApprovals
  // sheet (RequestID = RevisionID here, Stage = 'Secretary'/'President'/
  // 'Treasurer') rather than a new table, same philosophy as Schedule D
  // Payment Requests reusing it with their own Stage set. Status only
  // needs to track the one terminal state that can't be re-derived from
  // the approvals log — 'Applied' (the Treasurer has actually written the
  // new TotalBudget back into FinanceBudgets) — everything before that
  // (PendingApproval / fully approved / rejected) is computed live from
  // the approvals log by computeBudgetRevisionState(), same as every
  // other approval chain in this module.
  const TAB_BUDGET_REVISIONS = 'FinanceBudgetRevisions';
  const BUDGET_REVISION_COLS = ['RevisionID','Category','FYYear','CurrentBudget','ProposedBudget',
    'Notes','RequestedBy','RequestedDate','Status','AppliedDate','AppliedBy'];
  const CONTRACT_COLS = ['ContractID','Category','Vendor','VendorDetails','Nature',
    'PO_WO_Number','PolicyNumber','StartDate','EndDate','Status','ApprovedRequestID','Notes'];
  // Schedule D — Payment Approval Authority. A separate table from
  // FinanceApprovalRules on purpose: Schedule A/B/C tier by AMOUNT and
  // walk Administrative→Financial→EC→AGM; Schedule D tiers by PAYMENT
  // TYPE only and walks a fixed FM→OpsHead→Secretary→Treasurer→President
  // chain (each stage skippable per row) — genuinely different shapes,
  // forcing them into one table would mean either fake amount tiers or
  // fake approver columns. See computePaymentRequestState().
  const PAYMENT_RULE_COLS = ['PaymentType','FMRequired','OpsHeadRequired',
    'SecretaryRequired','TreasurerRequired','PresidentRequired','MinimumDocs',
    'RequiresContractLookup','Notes',
    // Which Schedule A/B/C spend Category(ies) this Payment Type is paid
    // against — comma-separated (a single Payment Type can cover several
    // spend categories, e.g. one "Utility Payments" type for several
    // separate utility-account categories). Drives both the Contract/
    // Approval-to-Spend link pickers on New Payment Request (filtered to
    // only show items registered/approved under a matching category) and
    // RequiresContractLookup's enforcement. Left blank for Payment Types
    // with no such upstream spend category (Salaries) or where mapping
    // hasn't been filled in yet — the link pickers fall back to showing
    // everything, unfiltered, rather than silently hiding the right
    // option because of an incomplete mapping.
    'SpendCategory'];

  let rulesCache = [];
  let requestsCache = [];
  let rolesCache = [];
  let budgetsCache = [];
  let budgetRevisionsCache = [];
  let contractsCache = [];
  let paymentRulesCache = [];
  let queueCardsCache = []; // PendingApproval requests THIS user can act on right now — see computeQueueCards()
  let myApprovalsNewNoteCounts = { spend: 0, payment: 0 }; // see computeMyApprovalsNewNoteCounts()
  let currentTopTab = 'home'; // 'home' | 'spend' | 'payment' | 'budget' | 'contracts'
  let currentView = 'mine'; // 'submit' | 'mine' | 'queue' | 'payments' | 'budget'
  let pendingAttachments = []; // up to 4: { name, file, isPhoto, compressedSizeBytes }
  // ADDED Oct 2026 — the single required EC Approval Note attachment,
  // kept as its own array (never more than 1 element) purely so it can
  // reuse renderDocAttachmentPicker's existing chip/remove UI unchanged.
  // See requiresEcNote/ECApprovalNoteURL.
  let pendingEcNote = [];
  let fillPrInApp = false; // Submit form: Purchase Requisition fill-in-app toggle
  let fillCsInApp = false; // Submit form: Comparative Statement fill-in-app toggle
  let pettyCashType = 'Expense'; // Submit form: Petty Cash's internal Type toggle

  // Financial Year runs Sept–Aug (MVOA's own convention, confirmed by the
  // user — NOT the generic Apr–Mar Indian society/RWA default this used to
  // assume). E.g. "2026-27" runs 1 Sep 2026 – 31 Aug 2027.
  function currentFY() {
    return fyFor(new Date());
  }
  function fyFor(date) {
    const y = date.getFullYear();
    const startYear = date.getMonth() >= 8 ? y : y - 1; // month index 8 = September
    return `${startYear}-${String(startYear + 1).slice(-2)}`;
  }
  function fyDateRange(fy) {
    const startYear = Number(fy.split('-')[0]);
    return { start: new Date(startYear, 8, 1), end: new Date(startYear + 1, 7, 31, 23, 59, 59) };
  }
  // ADDED Sept 2026 — see the 'Disabled' REQUEST_COLS comment and
  // toggleDisableAts. Case-insensitive/string-safe the same way every
  // other TRUE/blank sheet flag in this module is read.
  function isAtsDisabled(r) {
    return String(r.Disabled || '').toUpperCase() === 'TRUE';
  }
  function budgetInfoFor(category, fy) {
    const b = budgetsCache.find(x => x.Category === category && x.FYYear === fy);
    if (!b) return null;
    const total = Number(b.TotalBudget) || 0;
    const { start, end } = fyDateRange(fy);
    const inFy = r => { const d = new Date(r.RequestedDate); return d >= start && d <= end; };
    // "Consumed" = Approved requests against this category that are
    // Budgeted (Unbudgeted spend, by definition, doesn't draw against a
    // budget line) and fall within this FY. Each one starts out counted
    // at its own approved Amount — that's the reservation made the
    // moment the spend is approved, before any payment exists yet.
    //
    // For a one-time expense that later gets a Payment Request directly
    // linked to it (LinkedSpendRequestID) and that payment is itself
    // Approved, the reservation is replaced by the SUM of its linked,
    // Approved payment(s) — the actual committed amount, which can be
    // less (a cheaper final invoice), more (see the over-amount flag on
    // New Payment Request), or split across more than one payment (a
    // multi-installment CAPEX/AMC) than the original spend-approval
    // estimate. A linked payment still PendingApproval or Rejected
    // doesn't replace anything yet — the original estimate keeps
    // reserving the budget until a real payment amount is actually
    // locked in. Recurring/standing categories (linked via ContractID,
    // or not linked to a Payment Request at all) are untouched by this —
    // this only ever fires for requests something actually links back to
    // via LinkedSpendRequestID.
    const consumedViaSpendApproval = requestsCache
      .filter(r => r.Category === category && r.BudgetStatus === 'Budgeted' && r.Status === 'Approved')
      .filter(inFy)
      .reduce((sum, r) => {
        const linkedApprovedPayments = requestsCache.filter(p =>
          p.RequestType === 'PaymentRequest' && p.LinkedSpendRequestID === r.RequestID && p.Status === 'Approved');
        const linkedSum = linkedApprovedPayments.reduce((s, p) => s + (Number(p.Amount) || 0), 0);
        const estimate = Number(r.Amount) || 0;
        // REFINED Sept 2026, per explicit instruction: the app has no way
        // to know how many more ATPs are still expected against an ATS
        // that's still open, so while it remains enabled the ORIGINAL
        // estimate keeps reserving the budget until the booked (linked,
        // Approved) Payment Requests actually exceed it — never drops
        // below the estimate just because a smaller partial payment has
        // landed. Only once the ATS has been explicitly Disabled (see
        // isAtsDisabled/toggleDisableAts — the person's own signal that
        // no further ATPs are coming) does this switch unconditionally to
        // the real linked total, even if that's less than the estimate.
        const actual = isAtsDisabled(r) ? linkedSum : Math.max(estimate, linkedSum);
        return sum + actual;
      }, 0);
    // ADDED Sept 2026: some categories (e.g. Salaries) are never routed
    // through Spend Approval at all — they're submitted straight via
    // "New Payment Request" (Schedule D), so they never get a
    // BudgetStatus of 'Budgeted' and were previously invisible to Budget
    // Status entirely (the request existed and drew real money, but no
    // budget line ever reflected it). Counts every Approved Payment
    // Request in this category that ISN'T linked back to a Spend
    // Approval request — that "linked" case is exactly what the block
    // above already sums, so there's no overlap/double-count between the
    // two: a Payment Request is counted in exactly one of them,
    // depending on whether LinkedSpendRequestID is set.
    const consumedViaDirectPayment = requestsCache
      .filter(r => r.RequestType === 'PaymentRequest' && r.Category === category &&
        !r.LinkedSpendRequestID && r.Status === 'Approved')
      .filter(inFy)
      .reduce((sum, r) => sum + (Number(r.Amount) || 0), 0);
    const consumed = consumedViaSpendApproval + consumedViaDirectPayment;
    return { total, consumed, available: total - consumed, fy };
  }

  // ADDED Sept 2026 for the Dashboard's click-to-expand breakdowns —
  // itemized companion to budgetInfoFor() above: same two filters
  // (Spend-Approval-reserved/linked-actual, and un-linked direct Payment
  // Requests), same per-row "actual" math, but returns the individual
  // rows that were summed instead of just the total, so a category's
  // "Consumed" figure is never a number nobody can trace back to an
  // actual request. Deliberately mirrors budgetInfoFor's logic line for
  // line rather than sharing code with it, so the two can't silently
  // drift out of sync in a future edit without both being touched —
  // simplest guarantee that the drill-down always adds up to the exact
  // figure shown above it.
  function budgetConsumingEntriesFor(category, fy) {
    const { start, end } = fyDateRange(fy);
    const inFy = r => { const d = new Date(r.RequestedDate); return d >= start && d <= end; };
    const entries = [];
    requestsCache
      .filter(r => r.Category === category && r.BudgetStatus === 'Budgeted' && r.Status === 'Approved')
      .filter(inFy)
      .forEach(r => {
        const linkedApprovedPayments = requestsCache.filter(p =>
          p.RequestType === 'PaymentRequest' && p.LinkedSpendRequestID === r.RequestID && p.Status === 'Approved');
        const linkedSum = linkedApprovedPayments.reduce((s, p) => s + (Number(p.Amount) || 0), 0);
        const estimate = Number(r.Amount) || 0;
        const actual = isAtsDisabled(r) ? linkedSum : Math.max(estimate, linkedSum);
        const note = linkedApprovedPayments.length
          ? (isAtsDisabled(r)
              ? `Closed — actual amount from ${linkedApprovedPayments.length} linked payment${linkedApprovedPayments.length > 1 ? 's' : ''}`
              : `Approved estimate (kept until closed) — ${linkedApprovedPayments.length} linked payment${linkedApprovedPayments.length > 1 ? 's' : ''} so far`)
          : 'Approved estimate — no linked Payment Request yet';
        entries.push({
          requestId: r.RequestID, requestType: 'Approval to Spend', vendor: r.Vendor,
          amountCounted: actual, note, requestedBy: r.RequestedBy, date: r.RequestedDate
        });
      });
    requestsCache
      .filter(r => r.RequestType === 'PaymentRequest' && r.Category === category && !r.LinkedSpendRequestID && r.Status === 'Approved')
      .filter(inFy)
      .forEach(r => {
        entries.push({
          requestId: r.RequestID, requestType: 'Payment Request', vendor: r.Vendor,
          amountCounted: Number(r.Amount) || 0, note: 'Not linked to a Spend Approval — counted directly',
          requestedBy: r.RequestedBy, date: r.RequestedDate
        });
      });
    return entries.sort((a, b) => (b.date || '').localeCompare(a.date || ''));
  }

  // Which contracts are actually worth a "no lapse in coverage" warning —
  // the critical operational/safety services where an expired contract
  // means the service genuinely stops (maintenance, security, sewage,
  // garbage, pool) — not every one-off repair job (Repairs & Maintenance
  // one-time jobs like a kerb-wall repair or a well-maintenance callout
  // don't recur on a contract cycle, so their "expiry" isn't meaningful the
  // same way). Matched case-insensitively since Category is free text.
  const CONTRACT_EXPIRY_ALERT_CATEGORIES = [
    'maintenance & housekeeping services', 'security services',
    'swimming pool maintenance', 'sewage removal',
    'garbage removal', 'garbage collection'
  ];
  function isContractExpiryAlertEligible(c) {
    if (CONTRACT_EXPIRY_ALERT_CATEGORIES.includes(String(c.Category || '').toLowerCase().trim())) return true;
    // AMCs (DG Set AMC, Lift AMC, etc.) can sit under several different
    // Categories rather than having one Category of their own — "AMC" is
    // what actually gets typed into Nature (see that field's own
    // placeholder: "e.g. Annual AMC - DG Set"), so match there instead.
    if (/\bamc\b/i.test(c.Nature || '')) return true;
    return false;
  }
  // Contracts within CONTRACT_EXPIRY_LEAD_DAYS of their EndDate (or already
  // past it) — mirrors the same "Contract Expiring Soon" pattern already
  // built for Plant Rounds' AMC & Compliance, just with a 30-day lead
  // instead of that module's 14. Status is computed live from EndDate, not
  // trusted from the stored Status column (which is only meant for a
  // manual override like "Terminated" — see FinanceContracts design notes).
  // A blank EndDate means an open-ended commitment (e.g. a utility account
  // with no fixed expiry) — never flagged. Restricted to
  // isContractExpiryAlertEligible categories — see there for why.
  function computeExpiringContracts() {
    const today = new Date(); today.setHours(0, 0, 0, 0);
    return contractsCache
      .filter(c => c.EndDate && String(c.Status).toLowerCase() !== 'terminated')
      .filter(isContractExpiryAlertEligible)
      .map(c => {
        const end = new Date(c.EndDate);
        const daysLeft = Math.round((end - today) / 86400000);
        return Object.assign({}, c, { daysLeft });
      })
      .filter(c => c.daysLeft <= CONTRACT_EXPIRY_LEAD_DAYS)
      .sort((a, b) => a.daysLeft - b.daysLeft);
  }

  // ───────────────────────────────────────────────────────────
  // Row <-> object helpers (same pattern as module-ops.js)
  // ───────────────────────────────────────────────────────────
  function rowToObj(cols, row, rowNumber) {
    const o = { rowNumber };
    cols.forEach((c, i) => o[c] = row[i] !== undefined ? row[i] : '');
    return o;
  }
  function objToRow(cols, o) { return cols.map(c => o[c] !== undefined ? o[c] : ''); }

  async function loadAll(force) {
    // Perf fix: all independent tab reads now fire in ONE parallel batch
    // instead of mostly-sequential round trips — the old version did 3
    // parallel reads, then 4 MORE reads one after another (each its own
    // network round trip), then computeQueueCards() and
    // computeMyApprovalsNewNoteCounts() sequentially on top of that (each
    // with their own internal reads) — around 8-9 sequential round trips
    // per Finance open, which is what made the app take 10-14s to load.
    // The four "optional" tabs below still fail open exactly like before
    // (.catch(() => null) instead of try/catch — same effect).
    const [
      ruleRows, reqRows, roleRows,
      budgetRows, revRows, contractRows, pRuleRows, /* approvals prefetch */ , /* notes prefetch */ , pcEntryRows, pcMonthRows
    ] = await Promise.all([
      MVOA.sheetsRead(TAB_RULES, force),
      MVOA.sheetsRead(TAB_REQUESTS, force),
      MVOA.sheetsRead(TAB_ROLES, force),
      // Optional tab — Budget Available/Consumed only shows once this
      // exists; fails open so a fresh install without it yet doesn't
      // break anything else.
      MVOA.sheetsRead(TAB_BUDGETS, force).catch(() => null),
      // Optional tab — Budget Input/Revise buttons still work without it
      // (a fresh install just won't have any revision history yet);
      // fails open like the other optional tabs here.
      MVOA.sheetsRead(TAB_BUDGET_REVISIONS, force).catch(() => null),
      // Optional tab — Contract Expiring Soon banner only shows once this
      // exists; fails open so nothing breaks before it's set up.
      MVOA.sheetsRead(TAB_CONTRACTS, force).catch(() => null),
      // Optional tab — the "New Payment Request" flow only shows up once
      // this exists; fails open like the others above.
      MVOA.sheetsRead(TAB_PAYMENT_RULES, force).catch(() => null),
      // Cache-warming prefetches only (results intentionally unused here):
      // computeQueueCards() and computeMyApprovalsNewNoteCounts() below
      // still do their own reads of Approvals/Notes internally (unchanged
      // code), but sheetsRead() caches each tab for ~12s, so those reads
      // now land on a warm cache instead of making fresh network calls.
      MVOA.sheetsRead(TAB_APPROVALS, force).catch(() => null),
      MVOA.sheetsRead(TAB_NOTES, force).catch(() => null),
      // Petty Cash register (added Nov 2026) — optional tabs, auto-created on first save
      MVOA.sheetsRead(TAB_PC_ENTRIES, force).catch(() => null),
      MVOA.sheetsRead(TAB_PC_MONTHS, force).catch(() => null)
    ]);
    pcSetCaches(pcEntryRows, pcMonthRows);
    rulesCache = ruleRows.slice(1).map((r, i) => rowToObj(RULE_COLS, r, i + 2)).filter(r => r.RuleID);
    // ADDED Nov 2026 — newest-initiated first, everywhere: every list in
    // this module is built by filtering requestsCache, so sorting it once
    // here (rather than in each list) keeps all of them consistent.
    // rowNumber is stamped from the ORIGINAL sheet position by rowToObj, so
    // reordering the in-memory array never affects sheet writes.
    requestsCache = reqRows.slice(1).map((r, i) => rowToObj(REQUEST_COLS, r, i + 2)).filter(r => r.RequestID).sort(compareRequestedDesc);
    if (roleRows.length) {
      const rolesCols = buildRolesCols(roleRows[0]);
      rolesCache = roleRows.slice(1).map((r, i) => rowToObj(rolesCols, r, i + 2)).filter(r => r.Name);
    } else {
      rolesCache = [];
    }
    budgetsCache = budgetRows ? budgetRows.slice(1).map((r, i) => rowToObj(BUDGET_COLS, r, i + 2)).filter(b => b.BudgetID) : [];
    budgetRevisionsCache = revRows ? revRows.slice(1).map((r, i) => rowToObj(BUDGET_REVISION_COLS, r, i + 2)).filter(v => v.RevisionID) : [];
    contractsCache = contractRows ? contractRows.slice(1).map((r, i) => rowToObj(CONTRACT_COLS, r, i + 2)).filter(c => c.ContractID) : [];
    paymentRulesCache = pRuleRows ? pRuleRows.slice(1).map((r, i) => rowToObj(PAYMENT_RULE_COLS, r, i + 2)).filter(p => p.PaymentType) : [];
    // Bug found in testing: the "Approval Queue" nav-tab count used to just
    // count ALL PendingApproval requests, while the tab's own "Awaiting
    // your action" list correctly filtered to items THIS user can actually
    // act on — so the count could show "1 open" while the list said
    // "Nothing waiting on you right now" whenever that one item needed a
    // different approver. Both now read from this single cache so they can
    // never disagree.
    //
    // A second bug found alongside it: `force` was accepted by this
    // function but never actually passed to any of the sheetsRead() calls
    // above OR into computeQueueCards() below — so a read immediately
    // after a write (approve/reject/submit/etc.) could still be served a
    // cached snapshot from just before that write, making the count and
    // list BOTH wrong together (consistent with each other, but stale) —
    // exactly the symptom of it clearing up only after leaving and
    // re-entering the module, which forces a genuinely fresh load. Every
    // internal loadAll() call after a mutation now also passes true.
    //
    // Perf fix: these two used to run as sequential awaits, each doing its
    // own internal sheetsRead() of Approvals/Notes on top of everything
    // above; now they run in parallel, and (per the cache-warming prefetch
    // above) their internal reads land on a warm cache instead of the
    // network.
    const [queueResult, noteCountResult] = await Promise.allSettled([
      computeQueueCards(force, effectiveUser()),
      computeMyApprovalsNewNoteCounts(force, effectiveUser())
    ]);
    queueCardsCache = queueResult.status === 'fulfilled' ? queueResult.value : []; // fail closed on the count rather than showing a wrong number
    // Live count for the "✅ My Approvals" nav button itself — how many
    // requests this user previously approved/rejected now have an
    // unread note (see NotesOpenedAt/hasUnreadNote). Safe to show as a
    // real number here (unlike Sent Back, deliberately left uncounted
    // earlier) since it's now backed by genuine shared tracking, not a
    // heuristic — same underlying data the tab itself displays, so
    // count and content can't disagree.
    myApprovalsNewNoteCounts = noteCountResult.status === 'fulfilled' ? noteCountResult.value : { spend: 0, payment: 0 };
    updateBadge();
  }

  async function computeMyApprovalsNewNoteCounts(force, identityOverride) {
    const user = identityOverride || MVOA.getUser();
    const [approvalRows, noteRows] = await Promise.all([
      MVOA.sheetsRead(TAB_APPROVALS, force),
      MVOA.sheetsRead(TAB_NOTES, force)
    ]);
    const allApprovals = approvalRows.slice(1).map((r, i) => rowToObj(APPROVAL_COLS, r, i + 2));
    const allNotes = noteRows.slice(1).map((r, i) => rowToObj(NOTE_COLS, r, i + 2));
    const myRequestIds = new Set(allApprovals.filter(a => a.ApproverName === user.name).map(a => a.RequestID));
    let spend = 0, payment = 0;
    myRequestIds.forEach(id => {
      const req = requestsCache.find(r => r.RequestID === id);
      if (!req) return;
      const noteCount = allNotes.filter(n => n.RequestID === id).length;
      if (hasUnreadNote(req, noteCount)) {
        if (req.RequestType === 'PaymentRequest') payment++; else spend++;
      }
    });
    return { spend, payment };
  }

  // Recomputes the badge and patches just its DOM text — deliberately
  // NOT a full render(container), which would blow away whatever notes
  // panel the person just opened to trigger this in the first place.
  async function refreshMyApprovalsBadge(container) {
    try {
      myApprovalsNewNoteCounts = await computeMyApprovalsNewNoteCounts(true, effectiveUser());
    } catch (e) {
      return; // leave the badge as-is if this fails — best-effort
    }
    if (currentTopTab !== 'spend' && currentTopTab !== 'payment') return;
    const btn = container.querySelector('.ops-tab-btn[data-view="myapprovals"]');
    if (!btn) return;
    const t = subTabsFor(currentTopTab).find(x => x.view === 'myapprovals');
    if (!t) return;
    const newNoteCount = currentTopTab === 'spend' ? myApprovalsNewNoteCounts.spend : myApprovalsNewNoteCounts.payment;
    btn.innerHTML = `${t.label}${newNoteCount > 0 ? ` <span style="color:#b3261e;">(🆕 ${newNoteCount} new)</span>` : ''}`;
  }

  // One bulk Approvals read (instead of one read per pending request) to
  // work out which PendingApproval requests the CURRENT user can act on
  // right now — same eligibility rules as the Approval Queue view itself.
  // Persists Status:'Approved' for a request whose live-computed state is
  // fullyApproved but whose stored Status hasn't caught up yet. Normally
  // decide() is the only thing that writes Status:'Approved', and it only
  // runs in direct response to a fresh approval action on THAT request —
  // so a request that becomes fully approved WITHOUT a new triggering
  // event (e.g. the 27-Aug-2026 EC-carryover fix made several
  // already-fully-voted requests satisfy quorum retroactively, with no
  // new click to fire decide()) would otherwise sit permanently stuck at
  // PendingApproval: its own trail computes and displays as approved
  // (everything's re-derived live), but every OTHER view keying off the
  // stored Status — My Requests, the Payments/Accountant queue — would
  // never see it, since nothing would ever trigger the write. Called from
  // computeQueueCards on every loadAll() so this can't happen silently.
  // Looks up the specific FinanceApprovalRules tier-row a given Schedule
  // A/B/C request was actually approved against (by RuleID, stamped at
  // submit time) — used at approval-completion time to decide whether it
  // should route to the Disbursement Officer for procurement instead of
  // straight to the Accountant. Returns {} (not undefined) for a
  // PaymentRequest/Petty Cash/anything with no matching row, so callers
  // can read .ProcuredByDisbursement off the result unconditionally.
  function ruleForRequest(req) {
    return rulesCache.find(r => r.RuleID === req.RuleID) || {};
  }
  // 'PendingProcurement' routes a just-Approved request to the
  // Disbursement Officer's queue (see renderPayments) instead of leaving
  // DisbursementStage blank (the Accountant's queue) — only for
  // categories explicitly flagged ProcuredByDisbursement in
  // FinanceApprovalRules (e.g. "Online Purchase"). Blank for every other
  // category, same as before this feature existed.
  function disbursementStageOnApproval(rule) {
    // Bug found in testing: a fresh On Line Procurement request, approved
    // AFTER the confirmed-live deploy, still landed with DisbursementStage
    // blank in FinanceRequests column AF — despite FinanceApprovalRules
    // column P (R04) genuinely reading "Yes" and matching correctly by
    // RuleID. The likely cause is a hand-typed cell value that isn't an
    // EXACT byte-for-byte match to the string literal 'Yes' (a trailing
    // space, a different case, a stray non-breaking space from a paste) —
    // === is unforgiving of any of that. Trim + lowercase-compare instead,
    // so "Yes", "yes ", " YES", etc. all correctly flag the category.
    const flag = String((rule && rule.ProcuredByDisbursement) || '').trim().toLowerCase();
    return flag === 'yes' ? 'PendingProcurement' : '';
  }

  async function settleFullyApproved(req, extraFields) {
    if (req.Status !== 'PendingApproval') return; // already settled, or something else — nothing to do
    const now = new Date().toISOString();
    const updated = Object.assign({}, req, extraFields, { Status: 'Approved', StageEnteredAt: now, StageOpenedAt: '' });
    try {
      await MVOA.sheetsUpdateRow(TAB_REQUESTS, req.rowNumber, objToRow(REQUEST_COLS, updated));
      Object.assign(req, updated); // keep requestsCache consistent for the rest of THIS render pass too
      await MVOA.logAudit({ module: 'Finance', requestId: req.RequestID, eventType: 'Auto-settled (already fully approved)', comment: '', statusAfter: 'Approved' });
    } catch (e) { /* best-effort — will retry on the next loadAll() */ }
  }

  async function computeQueueCards(force, identityOverride) {
    const user = identityOverride || MVOA.getUser();
    const person = rolesCache.find(p => p.Name === user.name) || {};
    const pending = requestsCache.filter(r => r.Status === 'PendingApproval');
    if (!pending.length) return [];
    const approvalRows = await MVOA.sheetsRead(TAB_APPROVALS, force);
    const allApprovals = approvalRows.slice(1).map((r, i) => rowToObj(APPROVAL_COLS, r, i + 2));
    const cards = [];
    for (const req of pending) {
      const approvals = allApprovals.filter(a => a.RequestID === req.RequestID);
      // Schedule D Payment Requests use their own stage engine (FM→OpsHead
      // →Secretary→Treasurer→President) — genuinely different shape from
      // the Administrative/Financial/EC/AGM chain below, see
      // computePaymentRequestState().
      if (req.RequestType === 'PaymentRequest') {
        const pState = computePaymentRequestState(req, approvals);
        if (pState.fullyApproved) { await settleFullyApproved(req, {}); continue; }
        if (pState.rejected) continue;
        const eligible = pState.stage && pState.stage !== 'Initiator' && roleMatchesToken(person, PAYMENT_STAGE_ROLE_TOKEN[pState.stage]);
        if (eligible) cards.push({ req, state: pState, approvals });
        continue;
      }
      const state = computeRequestState(req, approvals);
      if (state.fullyApproved) {
        await settleFullyApproved(req, { ECApprovalCount: state.ecCount, DisbursementStage: disbursementStageOnApproval(ruleForRequest(req)) });
        continue;
      }
      if (state.rejected) continue;
      let eligible = false;
      if (state.stage === 'Administrative' || state.stage === 'Financial') {
        eligible = (state.groups || []).some(g => personMatchesAndGroup(person, g));
      } else if (state.stage === 'EC') {
        // Excludes anyone whose Administrative/Financial/EC approval
        // ALREADY counts toward EC quorum (see ecQualifyingApproverCount)
        // — without this, an EC member who approved earlier at
        // Administrative or Financial would still see a redundant
        // "Approve" card here even though their vote is already counted.
        eligible = isEcMember(person) && !approvals.some(a =>
          ['Administrative', 'Financial', 'EC'].includes(a.Stage) && a.Decision === 'Approved' && a.ApproverName === user.name);
      } else if (state.stage === 'AGM') {
        eligible = isAdmin(person);
      }
      if (eligible) cards.push({ req, state, approvals });
    }
    return cards;
  }

  function updateBadge() {
    const user = MVOA.getUser();
    const count = requestsCache.filter(r => r.Status === 'PendingApproval' && isEligibleForRequest(user, r)).length;
    MVOA.setAppBadge(count);
  }

  async function mount(container) {
    // currentTopTab/currentView are module-level state that otherwise
    // survives across visits (they're only ever changed by navigating
    // within Finance, never reset) — so leaving Finance mid-workflow
    // (e.g. on Payment Approval → Payments) and reopening it from Home
    // dropped the user right back into that same sub-view instead of the
    // top-level Spend/Payment/Budget/Contracts chooser. Every fresh open
    // from Home now always starts at that top-level chooser, per explicit
    // request — navigating within an open session (the sub-tabs, or the
    // "← Back to Finance Application" button) still behaves as before.
    currentTopTab = 'home';
    currentView = 'mine';
    // Every fresh open from Home also drops any View As in progress —
    // an admin who was looking through someone else's eyes last time
    // they had Finance open shouldn't silently still be in that mode
    // (and not see their own "Logged in as" reality) on the next visit.
    viewAsPerson = null;
    container.innerHTML = `<p class="muted">Loading…</p>`;
    // Perf fix: these two used to run as sequential awaits even though
    // they're fully independent of each other — now they run in parallel.
    // Still using separate outcomes below (not a shared try/catch) — the
    // PermissionsMatrix_Finance sheet tab may not exist yet (it's a new,
    // opt-in feature), and canViewFinanceSection/canEditFinanceSection both
    // default to fully open when the matrix hasn't loaded, so a missing tab
    // here should never take down the rest of the Finance Application.
    const [matrixResult, loadAllResult] = await Promise.allSettled([
      MVOA.loadFinancePermissionsMatrix(true),
      loadAll(true)
    ]);
    if (matrixResult.status === 'rejected') { /* PermissionsMatrix_Finance tab may not exist yet — defaults to fully open */ }
    if (loadAllResult.status === 'rejected') {
      container.innerHTML = `<p class="error-text">Could not load Finance Application: ${escapeHtml(loadAllResult.reason && loadAllResult.reason.message)}</p>`;
      return;
    }
    render(container);
  }

  // Section names for the Finance Permissions Matrix (see shared.js —
  // MVOA.canViewFinanceSection/canEditFinanceSection) — one per top-level
  // tab. Must match exactly what an admin types as the "Section" for that
  // tab's rows in the PermissionsMatrix_Finance sheet.
  const FINANCE_TOP_TAB_SECTION = { spend: 'Spend Approval', payment: 'Payment Approval', budget: 'Budget', contracts: 'Contracts', dashboard: 'Dashboard', pettycash: 'Petty Cash', approvedats: 'Approved ATS', overview: 'Overview' };
  // Recomputed at the top of render() for whichever top-level tab is
  // currently open — 'Edit' lets every action through exactly as before;
  // 'ReadOnly' (a Title with an explicit Read Only row for this tab) hides
  // every action that writes something (submit, approve/reject/send
  // back/resubmit, log/edit an Expense Sheet entry, release payment,
  // set/revise a budget, add a contract) while still allowing normal
  // browsing/viewing. Notes are treated as viewing/conversation, not an
  // "edit" of the underlying request, so asking or answering a
  // clarification stays available even under Read Only.
  let currentSectionCanEdit = true;

  // Sub-tabs for each of the two workflow groups. "Spend Approval" and
  // "Payment Approval" are the two top-level buckets requested — most
  // views (My Requests, My Approvals, Approval Queue) aren't inherently
  // type-specific, so they're offered under BOTH groups for convenience
  // rather than picking one arbitrary home for them. Approval Queue's
  // underlying list IS filtered by type per group (see renderQueue's
  // filterMode param) so each group only shows what's actually relevant
  // to it, even though the raw data is shared.
  function subTabsFor(topTab, canEdit) {
    if (topTab === 'spend') return [
      ...(canEdit ? [{ view: 'submit', label: '+ New Request' }] : []),
      { view: 'mine', label: 'My Requests' },
      { view: 'sentback', label: '🔁 Sent Back' },
      { view: 'myapprovals', label: '✅ My Approvals' },
      { view: 'queue', label: 'Approval Queue' },
      { view: 'budgetrevisions', label: '🔄 Budget Revisions' }
    ];
    if (topTab === 'payment') return [
      ...(canEdit ? [{ view: 'payreq', label: '💵 New Payment Request' }] : []),
      { view: 'mine', label: 'My Requests' },
      { view: 'sentback', label: '🔁 Sent Back' },
      { view: 'myapprovals', label: '✅ My Approvals' },
      { view: 'queue', label: 'Approval Queue' },
      { view: 'payments', label: '₹ Payments' }
    ];
    return [];
  }
  const TOP_TAB_DEFAULT_VIEW = { spend: 'mine', payment: 'payreq', budget: 'budget', contracts: 'contracts', dashboard: 'dashboard', pettycash: 'pettycash', approvedats: 'approvedats', overview: 'overview' };

  function render(container) {
    const realUser = MVOA.getUser();
    // "My stuff" identity for every identity-scoped filter below (My
    // Requests, Sent Back, My Approvals, Approval Queue eligibility, the
    // Finance Permissions Matrix lookups) — swaps to the impersonated
    // person while View As is active (see effectiveUser()). Every write
    // action still goes through realUser, and is disabled outright below
    // (currentSectionCanEdit) while viewing as someone else.
    const user = effectiveUser();
    const realPerson = currentPerson();
    const myRequests = requestsCache.filter(r => r.RequestedBy === user.name);
    // Tab-count badge only reflects requests still actually in flight —
    // a fully Paid/Rejected/settled one showing "(N open)" reads as if it
    // still needs attention when it doesn't (see isRequestTerminal). The
    // My Requests LIST itself is unaffected — it still shows every
    // request, Paid ones included, same as before.
    const myRequestsActive = myRequests.filter(r => !isRequestTerminal(r));
    const mineCountsSpend = countNewOpen(myRequestsActive.filter(r => r.RequestType !== 'PaymentRequest'));
    const mineCountsPayment = countNewOpen(myRequestsActive.filter(r => r.RequestType === 'PaymentRequest'));
    const queueCardsSpend = queueCardsCache.filter(c => c.req.RequestType !== 'PaymentRequest');
    const queueCardsPayment = queueCardsCache.filter(c => c.req.RequestType === 'PaymentRequest');
    const queueCountsSpend = countNewOpen(queueCardsSpend.map(c => c.req));
    const queueCountsPayment = countNewOpen(queueCardsPayment.map(c => c.req));
    const paymentsCounts = countNewOpen(paymentsVisibleForCurrentUser());
    const expiringContracts = computeExpiringContracts();
    const countSuffix = (c) => (c.open || c.newCount) ? ` (${c.open} open${c.newCount ? ` · ${c.newCount} new` : ''})` : '';
    const pendingBudgetRevisionsCount = budgetRevisionsCache.filter(r => r.Status !== 'Applied').length;
    const countFor = (view) => {
      if (view === 'mine') return currentTopTab === 'spend' ? mineCountsSpend : mineCountsPayment;
      if (view === 'queue') return currentTopTab === 'spend' ? queueCountsSpend : queueCountsPayment;
      if (view === 'payments') return paymentsCounts;
      if (view === 'budgetrevisions') return { open: pendingBudgetRevisionsCount, newCount: 0 };
      return { open: 0, newCount: 0 };
    };

    // "View As" control — only offered to admins (isAdmin(realPerson)),
    // and always keyed off the REAL login, never the identity currently
    // being impersonated (so switching to a non-admin person doesn't
    // hide the dropdown you'd need to switch back). Lists everyone else
    // in the Roles sheet; "— Myself —" clears it.
    const viewAsControlHtml = isAdmin(realPerson) ? `
      <span style="font-size:0.85rem;">
        👁️ View as:
        <select id="fin-viewas-select" style="font-size:0.85rem;">
          <option value="">— Myself —</option>
          ${rolesCache.filter(p => p.Name && p.Name !== realUser.name).map(p => `<option value="${escapeHtml(p.Name)}" ${viewAsPerson && viewAsPerson.Name === p.Name ? 'selected' : ''}>${escapeHtml(p.Name)}</option>`).join('')}
        </select>
      </span>` : '';
    // ADDED Nov 2026 — Petty Cash register flag: a past month whose entries
    // haven't been confirmed complete by the 7th of the following month.
    // Only shown to the people who can see the register.
    const pcOverdue = pcIsViewer(pcViewPerson()) ? pcOverdueMonths() : [];
    const headerHtml = `
      ${pcOverdue.length ? `
        <div class="mvoa-list-item" style="border:1px solid #b3261e;margin-bottom:12px;">
          <p style="margin:0 0 4px;font-weight:600;color:#b3261e;">💰 Petty Cash — entries not confirmed complete</p>
          <p style="margin:2px 0;">${pcOverdue.map(k => escapeHtml(pcMonthLabel(k))).join(', ')} — due by the ${PC_DUE_DAY}th of the following month. The FM should record any remaining entries and confirm the month complete in 💰 Petty Cash.</p>
        </div>` : ''}
      ${expiringContracts.length ? `
        <div class="mvoa-list-item" style="border:1px solid #b3261e;margin-bottom:12px;">
          <p style="margin:0 0 8px;font-weight:600;color:#b3261e;">📄 Contract Expiring Soon</p>
          ${expiringContracts.map(c => `
            <p style="margin:2px 0;">${escapeHtml(c.Vendor)} — ${escapeHtml(c.Nature || c.Category)} — <strong>${c.daysLeft < 0 ? `Expired ${-c.daysLeft} day(s) ago` : `Due in ${c.daysLeft} day(s)`}</strong></p>
          `).join('')}
        </div>` : ''}
      <div class="mvoa-row" style="margin-bottom:6px;">
        <span>${viewAsControlHtml}</span>
        <span class="muted" style="font-size:0.85rem;">Logged in as: <strong>${escapeHtml(realUser.name)}</strong>${realUser.role ? ` (${escapeHtml(realUser.role)})` : ''}</span>
      </div>
      ${isViewingAs() ? `
        <div class="mvoa-list-item" style="border:1px solid #185fa5;background:#e6f1fb;margin-bottom:12px;display:flex;justify-content:space-between;align-items:center;gap:10px;flex-wrap:wrap;">
          <span>👁️ Viewing as <strong>${escapeHtml(viewAsPerson.Name)}</strong>${viewAsPerson.Role ? ` (${escapeHtml(viewAsPerson.Role)})` : ''} — read only. My Requests, Sent Back, My Approvals and Approval Queue show what they'd see; nothing can be submitted, approved, rejected, or added as a note while viewing as someone else.</span>
          <button id="fin-viewas-exit-btn" class="btn-secondary" style="margin:0;">Exit view as</button>
        </div>` : ''}`;

    // Finance Permissions Matrix — see shared.js. A Title with "No access"
    // on the current top-level tab never even lands here (mount() always
    // starts at 'home', and the home buttons below are filtered to only
    // what's viewable) — but if it somehow did (e.g. an admin changed the
    // matrix mid-session), bounce back to the top-level chooser rather
    // than rendering a tab this Title shouldn't see.
    if (currentTopTab !== 'home' && !MVOA.canViewFinanceSection(FINANCE_TOP_TAB_SECTION[currentTopTab], user)) {
      currentTopTab = 'home';
      currentView = 'mine';
    }

    if (currentTopTab === 'home') {
      // Home screen — the 4 top-level buckets, filtered to what this
      // Title has at least Read Only access to per the Finance
      // Permissions Matrix (a tab with no matrix rows yet stays open to
      // everyone — see canViewFinanceSection).
      const ALL_TOP_TABS = [
        { key: 'overview', label: '🗂️ Overview' },
        { key: 'dashboard', label: '📈 Dashboard' },
        { key: 'spend', label: '📝 Spend Approval' },
        { key: 'payment', label: '💵 Payment Approval' },
        { key: 'pettycash', label: '💰 Petty Cash' },
        { key: 'budget', label: '📊 Budget' },
        { key: 'approvedats', label: '🔒 Approved ATS' },
        { key: 'contracts', label: '📄 Contracts' }
      ];
      // Requested: a "something landed here" alert right on the home
      // screen's top-level buttons, so a user doesn't have to open every
      // section just to find out where a new item is waiting — mirrors
      // the same 🆕-new styling already used one level down (e.g. "✅ My
      // Approvals (🆕 2 new)"), just surfaced a level higher. All of these
      // counts are already computed above, unconditionally, at the top of
      // render() — they don't depend on currentTopTab, so they're valid
      // even while sitting on the home screen. "New" here specifically
      // means "not yet opened since it moved" (see StageOpenedAt /
      // isItemNew) for Spend/Payment; Budget Revisions has no such
      // per-item tracking today, so it's shown as a plain pending count
      // in a different (amber, not red) color rather than mislabeled
      // "new"; Contracts reuses the expiring-soon count already computed
      // for the banner above. Dashboard has no queue of its own.
      const topTabAlert = {
        overview: null,
        dashboard: null,
        spend: (queueCountsSpend.newCount + mineCountsSpend.newCount + myApprovalsNewNoteCounts.spend) || null,
        payment: (queueCountsPayment.newCount + mineCountsPayment.newCount + paymentsCounts.newCount + myApprovalsNewNoteCounts.payment) || null,
        budget: pendingBudgetRevisionsCount || null,
        contracts: expiringContracts.length || null,
        pettycash: pcOverdue.length || null
      };
      const topTabAlertHtml = (key) => {
        const n = topTabAlert[key];
        if (!n) return '';
        const isNew = key === 'spend' || key === 'payment';
        const color = isNew || key === 'contracts' || key === 'pettycash' ? '#b3261e' : '#8a6d00';
        const bg = isNew || key === 'contracts' || key === 'pettycash' ? '#fbeaea' : '#fdf1cf';
        const text = isNew ? `🆕 ${n} new` : key === 'contracts' ? `⚠️ ${n} expiring` : key === 'pettycash' ? `⚠️ ${n} month${n === 1 ? '' : 's'} overdue` : `${n} pending`;
        return ` <span style="color:${color};background:${bg};border-radius:10px;padding:1px 7px;font-size:0.8rem;font-weight:600;">${text}</span>`;
      };
      const visibleTopTabs = ALL_TOP_TABS.filter(t => MVOA.canViewFinanceSection(FINANCE_TOP_TAB_SECTION[t.key], user))
        // Petty Cash register: FM / Treasurer / Secretary / President (and admins) only,
        // regardless of the permissions matrix.
        .filter(t => t.key !== 'pettycash' || pcIsViewer(pcViewPerson()));
      container.innerHTML = `
        ${headerHtml}
        ${visibleTopTabs.length ? `
          <div class="ops-tabs">
            ${visibleTopTabs.map(t => `<button data-toptab="${t.key}" class="ops-tab-btn">${t.label}${topTabAlertHtml(t.key)}</button>`).join('')}
          </div>` : `<p class="muted">You don't have access to any part of the Finance Application. Contact an admin if this seems wrong.</p>`}`;
      container.querySelectorAll('.ops-tab-btn[data-toptab]').forEach(btn => {
        btn.addEventListener('click', () => {
          currentTopTab = btn.dataset.toptab;
          currentView = TOP_TAB_DEFAULT_VIEW[currentTopTab];
          if (currentTopTab === 'contracts') contractsSubView = 'list';
          if (currentTopTab === 'dashboard') {
            dashboardDrilldownKey = null; dashboardDrilldownStageMap = null;
            dashboardStatDrilldownKey = null; dashboardBudgetDrilldownCategory = null;
            dashboardStatDrilldownStageMap = null;
          }
          render(container);
        });
      });
      wireViewAsControls(container);
      return;
    }

    currentSectionCanEdit = MVOA.canEditFinanceSection(FINANCE_TOP_TAB_SECTION[currentTopTab], user);
    // View As is always read-only, regardless of what the impersonated
    // person's own edit rights would normally be — this is the one line
    // that actually enforces "read only" for View As: every write action
    // in the module (submit, approve/reject, resubmit, log/edit an
    // Expense Sheet entry, release payment, set/revise a budget, add a
    // contract) is already gated on currentSectionCanEdit via the
    // Finance Permissions Matrix "Read Only" feature, so forcing it false
    // here disables all of them at once, no matter which section is open.
    if (isViewingAs()) currentSectionCanEdit = false;
    // A Read Only Title landing on a view that only exists to submit
    // something new (there is no read-only "form" to fall back to) gets
    // bounced to My Requests instead, same as subTabsFor() already
    // hiding that tab from the nav.
    if (!currentSectionCanEdit && (currentView === 'submit' || currentView === 'payreq')) currentView = 'mine';
    const subTabs = subTabsFor(currentTopTab, currentSectionCanEdit);
    const groupLabel = currentTopTab === 'spend' ? '📝 Spend Approval' : currentTopTab === 'payment' ? '💵 Payment Approval' : currentTopTab === 'pettycash' ? '💰 Petty Cash' : currentTopTab === 'budget' ? '📊 Budget' : currentTopTab === 'dashboard' ? '📈 Dashboard' : currentTopTab === 'approvedats' ? '🔒 Approved ATS' : currentTopTab === 'overview' ? '🗂️ Overview' : '📄 Contracts';
    const newNoteCount = currentTopTab === 'spend' ? myApprovalsNewNoteCounts.spend : myApprovalsNewNoteCounts.payment;
    const tabLabelHtml = (t) => t.view === 'myapprovals'
      ? `${t.label}${newNoteCount > 0 ? ` <span style="color:#b3261e;">(🆕 ${newNoteCount} new)</span>` : ''}`
      : `${t.label}${countSuffix(countFor(t.view))}`;
    container.innerHTML = `
      <div class="mvoa-row" style="margin-bottom:10px;">
        <button id="fin-back-btn" class="btn-secondary">← Back to Finance Application</button>
      </div>
      ${headerHtml}
      <p style="margin:0 0 8px;font-weight:600;color:var(--mvoa-blue);">${groupLabel}</p>
      <div class="ops-tabs">
        ${subTabs.map(t => `<button data-view="${t.view}" class="ops-tab-btn ${currentView===t.view?'active':''}">${tabLabelHtml(t)}</button>`).join('')}
        <button id="fin-refresh-btn" class="ops-tab-btn" title="Reload from sheet" style="margin-left:auto;">↻ Refresh</button>
      </div>
      <div id="fin-view-body"></div>
    `;
    container.querySelectorAll('.ops-tab-btn[data-view]').forEach(btn => {
      btn.addEventListener('click', () => {
        currentView = btn.dataset.view;
        render(container);
      });
    });
    container.querySelector('#fin-back-btn').addEventListener('click', () => { currentTopTab = 'home'; render(container); });
    wireViewAsControls(container);
    container.querySelector('#fin-refresh-btn').addEventListener('click', async () => {
      const btn = container.querySelector('#fin-refresh-btn');
      const original = btn.textContent;
      btn.disabled = true; btn.textContent = '↻ Refreshing…';
      try {
        await loadAll(true);
        render(container);
      } catch (e) {
        btn.disabled = false; btn.textContent = original;
        alert('Refresh failed: ' + e.message);
      }
    });
    const body = container.querySelector('#fin-view-body');
    if (currentView === 'submit') renderSubmitForm(body, container);
    else if (currentView === 'payreq') renderPaymentRequestForm(body, container);
    else if (currentView === 'myapprovals') renderMyApprovals(body, container, currentTopTab === 'spend' ? 'spend' : 'payment');
    else if (currentView === 'sentback') renderSentBack(body, container, currentTopTab === 'spend' ? 'spend' : 'payment');
    else if (currentView === 'queue') renderQueue(body, container, currentTopTab === 'spend' ? 'spend' : 'payment');
    else if (currentView === 'payments') renderPayments(body, container);
    else if (currentView === 'budget') renderBudgetStatus(body, container);
    else if (currentView === 'budgetrevisions') {
      const person = currentPerson();
      renderBudgetRevisionsSection(body, container, person, currentSectionCanEdit && (isTreasurerPerson(person) || isAdmin(person)));
    }
    else if (currentView === 'contracts') { if (contractsSubView === 'form') renderContractForm(body, container); else renderContractsList(body, container); }
    else if (currentView === 'dashboard') renderDashboardTab(body, container);
    else if (currentView === 'pettycash') renderPettyCashRegister(body, container);
    else if (currentView === 'approvedats') renderApprovedAtsList(body, container);
    else if (currentView === 'overview') renderOverviewTab(body, container);
    else renderMine(body, container, currentTopTab === 'spend' ? 'spend' : currentTopTab === 'payment' ? 'payment' : null);
  }

  // Wires the "View as" dropdown and the "Exit view as" banner button —
  // called from both render() branches (home screen and the sub-tab
  // screen) since headerHtml is injected in both places. Either control
  // may be absent from the current markup (dropdown only renders for
  // admins; the exit button only while isViewingAs()), so both lookups
  // are optional.
  function wireViewAsControls(container) {
    const sel = container.querySelector('#fin-viewas-select');
    if (sel) sel.addEventListener('change', () => handleViewAsChange(sel.value || null, container));
    const exitBtn = container.querySelector('#fin-viewas-exit-btn');
    if (exitBtn) exitBtn.addEventListener('click', () => handleViewAsChange(null, container));
  }

  // Switches (or clears) the impersonated identity and refreshes the two
  // caches that are computed ahead of render() rather than during it
  // (queueCardsCache, myApprovalsNewNoteCounts) so Approval Queue and the
  // My Approvals badge immediately reflect the new identity too, not just
  // My Requests/Sent Back/My Approvals' own filters. Safe to recompute
  // repeatedly — computeQueueCards() only ever settles a request that's
  // still genuinely PendingApproval in requestsCache, and marks it
  // Approved in place the first time, so a second pass for a different
  // identity just skips it. Doesn't touch currentTopTab/currentView —
  // render() already bounces to Home on its own if the newly-impersonated
  // person can't view whatever section is currently open.
  async function handleViewAsChange(name, container) {
    viewAsPerson = name ? (rolesCache.find(p => p.Name === name) || null) : null;
    try {
      queueCardsCache = await computeQueueCards(false, effectiveUser());
      myApprovalsNewNoteCounts = await computeMyApprovalsNewNoteCounts(false, effectiveUser());
    } catch (e) { /* best-effort — worst case these two catch up on the next Refresh */ }
    render(container);
  }

  // ══════════════════════════════════════════════════════════════════
  // PETTY CASH REGISTER (ADDED Nov 2026) — replaces the old request/
  // approval flow for Petty Cash. Initiation and approval now happen OFF
  // the app; the FM records every cash-in and expense here, mirroring the
  // "Details for Cash expenses" sheet (Date | Cash on hand (opening) | Inv
  // No. | Name of the party | Expense incurred by | Nature of the expense |
  // Amount | Document upload (optional) | Cash on hand (closing)).
  //
  // Two new sheet tabs (auto-created on first save):
  //   FinancePettyCashRegister — one row per entry (PC_ENTRY_COLS).
  //   FinancePettyCashMonths   — one row per month that has been given an
  //     explicit opening balance and/or confirmed complete (PC_MONTH_COLS).
  //
  // Opening/closing "cash on hand" are never stored per row: they are
  // recomputed in date order every time (pcBuildLedger), so editing or
  // deleting an entry automatically re-flows every balance after it.
  // A month's opening is the previous month's closing, unless that month
  // has an explicit OpeningBalance row (the first-ever opening, or a
  // Treasurer adjustment).
  //
  // Who: visible to FM, Treasurer, Secretary, President (and admins).
  // FM adds entries and edits them while the month is open; the Treasurer
  // (and admins) can edit any entry at any time, delete with a reason, and
  // reopen a completed month. FM confirms a past month "complete"; until
  // then a flag is raised from the 7th of the following month.
  // ══════════════════════════════════════════════════════════════════
  const TAB_PC_ENTRIES = 'FinancePettyCashRegister';
  const TAB_PC_MONTHS = 'FinancePettyCashMonths';
  const PC_ENTRY_COLS = ['EntryID','EntryDate','EntryType','InvoiceNo','PartyName','IncurredBy','Nature','Amount','DocURLs','EnteredBy','EnteredAt','EditedBy','EditedAt'];
  const PC_MONTH_COLS = ['MonthKey','OpeningBalance','CompletedBy','CompletedAt','ReopenedBy','ReopenedAt'];
  const PC_DUE_DAY = 7;   // previous month must be confirmed complete by this day of the next month
  const PC_MAX_DOCS = 3;
  let pcEntriesCache = [];
  let pcMonthsCache = [];
  let pcSelectedMonth = null;

  function pcSetCaches(entryRows, monthRows) {
    pcEntriesCache = entryRows ? entryRows.slice(1).map((r, i) => rowToObj(PC_ENTRY_COLS, r, i + 2)).filter(e => e.EntryID) : [];
    pcMonthsCache = monthRows ? monthRows.slice(1).map((r, i) => rowToObj(PC_MONTH_COLS, r, i + 2)).filter(m => m.MonthKey) : [];
  }
  async function pcLoad(force) {
    const [entryRows, monthRows] = await Promise.all([
      MVOA.sheetsRead(TAB_PC_ENTRIES, force).catch(() => null),
      MVOA.sheetsRead(TAB_PC_MONTHS, force).catch(() => null)
    ]);
    pcSetCaches(entryRows, monthRows);
  }

  // ── small date helpers ('YYYY-MM' month keys, 'YYYY-MM-DD' entry dates)
  const PC_MONTH_RE = /^\d{4}-\d{2}$/;
  const PC_DATE_RE = /^\d{4}-\d{2}-\d{2}/;
  function pcMonthOf(dateStr) { return String(dateStr || '').slice(0, 7); }
  function pcMonthLabel(key) {
    const [y, m] = key.split('-').map(Number);
    return new Date(y, m - 1, 1).toLocaleDateString([], { month: 'long', year: 'numeric' });
  }
  function pcAddMonths(key, n) {
    const [y, m] = key.split('-').map(Number);
    const d = new Date(y, m - 1 + n, 1);
    return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}`;
  }
  function pcAmt(e) { return Number(e.Amount) || 0; }
  function pcMonthRow(key) { return pcMonthsCache.find(m => m.MonthKey === key); }
  function pcIsCompleted(key) { const m = pcMonthRow(key); return !!(m && m.CompletedAt); }
  function pcExplicitOpening(m) {
    if (!m || m.OpeningBalance == null || String(m.OpeningBalance).trim() === '') return undefined;
    const n = Number(m.OpeningBalance);
    return isNaN(n) ? undefined : n;
  }
  function pcCompareEntries(a, b) {
    if (a.EntryDate !== b.EntryDate) return String(a.EntryDate).localeCompare(String(b.EntryDate));
    if ((a.EnteredAt || '') !== (b.EnteredAt || '')) return String(a.EnteredAt || '').localeCompare(String(b.EnteredAt || ''));
    return String(a.EntryID).localeCompare(String(b.EntryID), undefined, { numeric: true });
  }
  function pcDocUrls(e) { return String(e.DocURLs || '').split('|').map(s => s.trim()).filter(Boolean); }

  // Builds the full running ledger. excludeEntryId lets the entry form ask
  // "what would cash on hand be without the entry I'm editing?".
  function pcBuildLedger(excludeEntryId) {
    const entries = pcEntriesCache.filter(e => e.EntryID !== excludeEntryId && PC_DATE_RE.test(e.EntryDate || ''));
    const explicit = {};
    pcMonthsCache.forEach(m => {
      const v = pcExplicitOpening(m);
      if (v !== undefined && PC_MONTH_RE.test(m.MonthKey)) explicit[m.MonthKey] = v;
    });
    const candidates = [...Object.keys(explicit), ...entries.map(e => pcMonthOf(e.EntryDate))].sort();
    if (!candidates.length) return { start: null, end: null, byMonth: {}, keys: [] };
    const start = candidates[0];
    let end = candidates[candidates.length - 1];
    const cur = currentMonthStr();
    if (cur > end) end = cur;
    const byMonth = {}, keys = [];
    let running = 0;
    for (let k = start, guard = 0; k <= end && guard < 600; k = pcAddMonths(k, 1), guard++) {
      if (explicit[k] !== undefined) running = explicit[k];
      const opening = running;
      let expense = 0, cashIn = 0;
      const rows = entries.filter(e => pcMonthOf(e.EntryDate) === k).sort(pcCompareEntries).map(e => {
        const op = running;
        const a = pcAmt(e);
        if (e.EntryType === 'CashIn') { running += a; cashIn += a; } else { running -= a; expense += a; }
        return Object.assign({}, e, { _opening: op, _closing: running });
      });
      byMonth[k] = { opening, closing: running, rows, expense, cashIn };
      keys.push(k);
    }
    return { start, end, byMonth, keys };
  }
  // Cash on hand at the END of the given date (used for the over-balance warning).
  function pcBalanceAsOf(dateStr, excludeEntryId) {
    const L = pcBuildLedger(excludeEntryId);
    const key = pcMonthOf(dateStr);
    const prev = L.byMonth[key];
    if (!prev) {
      // Date is outside the ledger range — nothing recorded yet, so use the latest known closing.
      const lastKey = L.keys[L.keys.length - 1];
      return lastKey ? L.byMonth[lastKey].closing : 0;
    }
    let bal = prev.opening;
    prev.rows.forEach(r => { if (r.EntryDate <= dateStr) bal = r._closing; });
    return bal;
  }
  // Past months (from the register's first month) not yet confirmed complete
  // whose "complete by the 7th" deadline has passed.
  function pcOverdueMonths() {
    const L = pcBuildLedger();
    if (!L.start) return [];
    const cur = currentMonthStr();
    const lastDue = new Date().getDate() >= PC_DUE_DAY ? pcAddMonths(cur, -1) : pcAddMonths(cur, -2);
    const out = [];
    for (let k = L.start, guard = 0; k <= lastDue && guard < 600; k = pcAddMonths(k, 1), guard++) {
      if (!pcIsCompleted(k)) out.push(k);
    }
    return out;
  }

  // ── who can do what
  function pcIsFm(p) { return roleMatchesToken(p, 'fm') || (p.Title || '').toLowerCase().indexOf('finance manager') !== -1; }
  function pcIsTreasurerLike(p) { return isTreasurerPerson(p) || isAdmin(p); }
  function pcIsViewer(p) { return pcIsFm(p) || isTreasurerPerson(p) || isSecretaryPerson(p) || isPresidentPerson(p) || isAdmin(p); }
  function pcViewPerson() {
    const u = effectiveUser();
    return rolesCache.find(p => p.Name === u.name) || { Name: u.name, Role: u.role, Title: u.title };
  }

  async function pcSaveMonthRow(key, patch) {
    await MVOA.sheetsEnsureTab(TAB_PC_MONTHS, PC_MONTH_COLS);
    await pcLoad(true);
    const existing = pcMonthRow(key);
    if (existing) {
      await MVOA.sheetsUpdateRow(TAB_PC_MONTHS, existing.rowNumber, objToRow(PC_MONTH_COLS, Object.assign({}, existing, patch)));
    } else {
      await MVOA.sheetsAppend(TAB_PC_MONTHS, objToRow(PC_MONTH_COLS, Object.assign({ MonthKey: key, OpeningBalance: '', CompletedBy: '', CompletedAt: '', ReopenedBy: '', ReopenedAt: '' }, patch)));
    }
  }
  function pcAudit(entryId, eventType, comment) {
    return MVOA.logAudit({ module: 'Finance', requestId: entryId || '', eventType, comment: comment || '', statusAfter: '' });
  }

  function renderPettyCashRegister(body, container) {
    const viewer = pcViewPerson();
    if (!pcIsViewer(viewer)) {
      body.innerHTML = `<p class="muted">The Petty Cash register is visible to the FM, Treasurer, Secretary and President only.</p>`;
      return;
    }
    const real = currentPerson();
    const user = MVOA.getUser();
    const canWrite = currentSectionCanEdit && !isViewingAs();
    const realIsFm = pcIsFm(real);
    const realTres = pcIsTreasurerLike(real);
    const L = pcBuildLedger();
    const cur = currentMonthStr();

    // ── Nothing recorded yet: first-time setup of the opening cash on hand
    if (!L.start) {
      const canSetup = canWrite && (realIsFm || realTres);
      const options = [0, -1, -2, -3, -4, -5].map(n => pcAddMonths(cur, n));
      body.innerHTML = `
        <div class="card" style="max-width:520px;margin:0;">
          <h3 style="margin-top:0;">💰 Petty Cash Register</h3>
          <p class="muted">Petty Cash requests and approvals now happen off the app; the FM records every cash-in and expense here. To start the register, set the cash on hand at the beginning of the first month.</p>
          ${canSetup ? `
            <label>Register starts from
              <select id="pc-setup-month" style="width:100%;margin-bottom:8px;">${options.map(m => `<option value="${m}">${escapeHtml(pcMonthLabel(m))}</option>`).join('')}</select>
            </label>
            <label>Opening cash on hand (₹) on the 1st of that month
              <input type="number" id="pc-setup-amount" min="0" step="0.01" style="width:100%;box-sizing:border-box;margin-bottom:8px;">
            </label>
            <p class="error-text" id="pc-setup-err" style="min-height:1em;"></p>
            <button class="btn-primary" id="pc-setup-btn" style="margin:0;">Start Register</button>
          ` : `<p class="muted">Waiting for the FM or Treasurer to set the opening balance.</p>`}
        </div>`;
      const btn = body.querySelector('#pc-setup-btn');
      if (btn) btn.addEventListener('click', async () => {
        const amt = body.querySelector('#pc-setup-amount').value;
        const errEl = body.querySelector('#pc-setup-err');
        if (amt === '' || isNaN(Number(amt)) || Number(amt) < 0) { errEl.textContent = 'Please enter the opening cash on hand (zero or more).'; return; }
        const key = body.querySelector('#pc-setup-month').value;
        setBtnBusy(btn, 'Saving…');
        try {
          await pcSaveMonthRow(key, { OpeningBalance: Number(amt) });
          await pcAudit('', 'Petty Cash register started', `Opening cash on hand ${formatAmount(Number(amt))} for ${pcMonthLabel(key)}`);
          await pcLoad(true);
          render(container);
        } catch (e) {
          errEl.textContent = 'Could not save: ' + e.message;
          clearBtnBusy(btn, 'Start Register');
        }
      });
      return;
    }

    // ── Month selection
    const keysNewestFirst = L.keys.slice().reverse();
    if (!pcSelectedMonth || !L.byMonth[pcSelectedMonth]) pcSelectedMonth = L.keys.includes(cur) ? cur : keysNewestFirst[0];
    const month = pcSelectedMonth;
    const M = L.byMonth[month];
    const monthRow = pcMonthRow(month);
    const completed = pcIsCompleted(month);
    const isPast = month < cur;
    const dueDate = new Date(Number(pcAddMonths(month, 1).slice(0, 4)), Number(pcAddMonths(month, 1).slice(5)) - 1, PC_DUE_DAY);
    const overdue = !completed && new Date() >= dueDate && isPast;
    const overdueMonths = pcOverdueMonths();

    const canAdd = canWrite && (realIsFm || realTres) && (realTres || !completed);
    const canConfirm = canWrite && (realIsFm || realTres) && isPast && !completed;
    const canReopen = canWrite && realTres && completed;
    const canEntryEdit = (e) => canWrite && (realTres || (realIsFm && !pcIsCompleted(pcMonthOf(e.EntryDate))));
    const canEntryDelete = canWrite && realTres;

    const statusHtml = completed
      ? `<p style="margin:0 0 10px;color:#1e6b33;">✅ Confirmed complete by <strong>${escapeHtml(monthRow.CompletedBy)}</strong> on ${formatDate(monthRow.CompletedAt)}${realIsFm && !realTres ? ' — locked; ask the Treasurer if something needs correcting.' : ''}</p>`
      : isPast
        ? `<p style="margin:0 0 10px;color:${overdue ? '#b3261e' : '#8a6d00'};font-weight:600;">${overdue ? '⚠️ Overdue — ' : '⏳ '}${escapeHtml(pcMonthLabel(month))} entries not yet confirmed complete (due by the ${PC_DUE_DAY}th of ${escapeHtml(pcMonthLabel(pcAddMonths(month, 1)))}).</p>`
        : `<p class="muted" style="margin:0 0 10px;">Current month — open for entries.</p>`;
    const otherOverdue = overdueMonths.filter(k => k !== month);

    const rowsHtml = M.rows.map(e => {
      const isIn = e.EntryType === 'CashIn';
      const docs = pcDocUrls(e).map((u, i) => `<a href="${escapeHtml(u)}" target="_blank" rel="noopener">📎 ${i + 1}</a>`).join(' ');
      const actions = [
        canEntryEdit(e) ? `<button class="btn-secondary pc-edit-btn" data-entry-id="${escapeHtml(e.EntryID)}" style="font-size:0.75rem;padding:3px 8px;margin:0 4px 4px 0;">✏️ Edit</button>` : '',
        canEntryDelete ? `<button class="btn-secondary pc-del-btn" data-entry-id="${escapeHtml(e.EntryID)}" style="font-size:0.75rem;padding:3px 8px;margin:0 0 4px;color:#b3261e;">🗑️</button>` : ''
      ].join('');
      return `<tr>
        <td style="white-space:nowrap;">${escapeHtml(formatDateOnly(e.EntryDate))}</td>
        <td style="text-align:right;">${formatAmount(e._opening)}</td>
        <td>${isIn ? '' : escapeHtml(e.InvoiceNo || '')}</td>
        <td>${escapeHtml(e.PartyName || '')}</td>
        <td>${escapeHtml(e.IncurredBy || '')}</td>
        <td>${isIn ? '💵 <strong>Cash in</strong> — ' : ''}${escapeHtml(e.Nature || '')}
          <br><span class="muted" style="font-size:0.75rem;">Entered by ${escapeHtml(e.EnteredBy || '—')} · ${formatDate(e.EnteredAt)}${e.EditedBy ? ` · ✏️ edited by ${escapeHtml(e.EditedBy)} · ${formatDate(e.EditedAt)}` : ''}</span></td>
        <td style="text-align:right;color:#b3261e;">${isIn ? '' : formatAmount(pcAmt(e))}</td>
        <td style="text-align:right;color:#1e6b33;">${isIn ? formatAmount(pcAmt(e)) : ''}</td>
        <td style="text-align:right;font-weight:600;">${formatAmount(e._closing)}</td>
        <td style="white-space:nowrap;">${docs || '<span class="muted">—</span>'}</td>
        <td>${actions}</td>
      </tr>`;
    }).join('');

    const tile = (label, value, color) => `<div style="flex:1 1 130px;border:1px solid #dde3ea;border-radius:8px;padding:8px 10px;background:#fff;"><div class="muted" style="font-size:0.75rem;">${label}</div><div style="font-size:1.1rem;font-weight:700;${color ? 'color:' + color + ';' : ''}">${value}</div></div>`;

    body.innerHTML = `
      <div class="card">
        <div class="mvoa-row" style="margin-bottom:10px;flex-wrap:wrap;gap:10px;align-items:center;">
          <h3 style="margin:0;">💰 Petty Cash Register — ${escapeHtml(pcMonthLabel(month))}</h3>
          <label style="margin:0;">Month
            <select id="pc-month-select">
              ${keysNewestFirst.map(k => `<option value="${k}" ${k === month ? 'selected' : ''}>${escapeHtml(pcMonthLabel(k))}${k === cur ? ' (current)' : ''}${!pcIsCompleted(k) && k < cur ? ' ⏳' : ''}</option>`).join('')}
            </select>
          </label>
        </div>
        ${otherOverdue.length ? `<p style="margin:0 0 10px;color:#b3261e;font-weight:600;">⚠️ Also not yet confirmed complete: ${otherOverdue.map(k => escapeHtml(pcMonthLabel(k))).join(', ')}</p>` : ''}
        ${statusHtml}
        <div style="display:flex;gap:8px;flex-wrap:wrap;margin-bottom:12px;">
          ${canAdd ? `<button class="btn-primary" id="pc-add-btn" style="margin:0;">➕ Add Entry</button>` : ''}
          ${canConfirm ? `<button class="btn-secondary" id="pc-confirm-btn" style="margin:0;">✅ Confirm ${escapeHtml(pcMonthLabel(month))} complete</button>` : ''}
          ${canReopen ? `<button class="btn-secondary" id="pc-reopen-btn" style="margin:0;">🔓 Reopen month</button>` : ''}
          <button class="btn-secondary" id="pc-print-btn" style="margin:0;">🖨️ Print / Save as PDF</button>
          ${canWrite && realTres ? `<button class="btn-secondary" id="pc-opening-btn" style="margin:0;" title="Overrides the amount carried forward from the previous month">✏️ Opening balance</button>` : ''}
        </div>
        <div style="display:flex;gap:8px;flex-wrap:wrap;margin-bottom:12px;">
          ${tile('Opening cash on hand', formatAmount(M.opening))}
          ${tile('Cash in', formatAmount(M.cashIn), '#1e6b33')}
          ${tile('Expenses', formatAmount(M.expense), '#b3261e')}
          ${tile(month === cur ? 'Cash on hand now' : 'Closing cash on hand', formatAmount(M.closing), M.closing < 0 ? '#b3261e' : '')}
        </div>
        <div style="overflow-x:auto;">
          <table class="mvoa-table" style="min-width:900px;">
            <thead>
              <tr>
                <th>Date</th><th style="text-align:right;">Cash on hand<br><span class="muted" style="font-weight:400;">(opening)</span></th>
                <th>Inv No.</th><th>Name of the party<br><span class="muted" style="font-weight:400;">(bill / vendor)</span></th>
                <th>Expense incurred by<br><span class="muted" style="font-weight:400;">(MVOA staff)</span></th><th>Nature of the expense</th>
                <th style="text-align:right;">Expense<br><span class="muted" style="font-weight:400;">(INR)</span></th><th style="text-align:right;">Cash in<br><span class="muted" style="font-weight:400;">(INR)</span></th>
                <th style="text-align:right;">Cash on hand<br><span class="muted" style="font-weight:400;">(closing)</span></th><th>Documents</th><th></th>
              </tr>
            </thead>
            <tbody>
              ${rowsHtml || `<tr><td colspan="11" class="muted" style="text-align:center;">No entries recorded for ${escapeHtml(pcMonthLabel(month))}.</td></tr>`}
            </tbody>
          </table>
        </div>
      </div>`;

    body.querySelector('#pc-month-select').addEventListener('change', (e) => {
      pcSelectedMonth = e.target.value;
      renderPettyCashRegister(body, container);
    });
    body.querySelector('#pc-print-btn').addEventListener('click', () => printPcStatement(month, M, { completed, monthRow, user }));
    const addBtn = body.querySelector('#pc-add-btn');
    if (addBtn) addBtn.addEventListener('click', () => openPcEntryDialog(null, container, month));
    body.querySelectorAll('.pc-edit-btn').forEach(btn => btn.addEventListener('click', () => openPcEntryDialog(btn.dataset.entryId, container, month)));
    body.querySelectorAll('.pc-del-btn').forEach(btn => btn.addEventListener('click', () => {
      const e = pcEntriesCache.find(x => x.EntryID === btn.dataset.entryId);
      if (!e) return;
      const reason = prompt(`Delete this entry (${formatDateOnly(e.EntryDate)} — ${e.Nature || e.PartyName || ''} — ${formatAmount(pcAmt(e))})?\nPlease enter the reason for deleting it:`);
      if (!reason || !reason.trim()) return;
      runOnce(btn, 'Deleting…', async () => {
        try {
          await pcLoad(true);
          const fresh = pcEntriesCache.find(x => x.EntryID === e.EntryID);
          if (!fresh) throw new Error('Entry not found — refresh and try again');
          await MVOA.sheetsDeleteRows(TAB_PC_ENTRIES, [fresh.rowNumber]);
          await pcAudit(e.EntryID, 'Petty Cash entry deleted', `${user.name} deleted: ${fresh.EntryDate} · ${fresh.EntryType} · ${fresh.PartyName || ''} · ${fresh.Nature || ''} · ${formatAmount(pcAmt(fresh))}. Reason: ${reason.trim()}`);
          await pcLoad(true);
          render(container);
        } catch (err) { alert('Could not delete: ' + err.message); }
      });
    }));
    const confirmBtn = body.querySelector('#pc-confirm-btn');
    if (confirmBtn) confirmBtn.addEventListener('click', () => {
      const note = M.rows.length ? '' : '\n\nNo entries were recorded for this month.';
      if (!confirm(`Confirm that ALL ${pcMonthLabel(month)} petty cash entries are recorded?${note}\n\nThe month will then be locked for the FM (the Treasurer can still edit).`)) return;
      runOnce(confirmBtn, 'Saving…', async () => {
        try {
          await pcSaveMonthRow(month, { CompletedBy: user.name, CompletedAt: new Date().toISOString(), ReopenedBy: '', ReopenedAt: '' });
          await pcAudit('', 'Petty Cash month confirmed complete', pcMonthLabel(month));
          await pcLoad(true);
          render(container);
        } catch (err) { alert('Could not save: ' + err.message); }
      });
    });
    const reopenBtn = body.querySelector('#pc-reopen-btn');
    if (reopenBtn) reopenBtn.addEventListener('click', () => {
      if (!confirm(`Reopen ${pcMonthLabel(month)}? The FM will be able to add and edit entries again, and the month will count as not complete until it is confirmed again.`)) return;
      runOnce(reopenBtn, 'Reopening…', async () => {
        try {
          await pcSaveMonthRow(month, { CompletedBy: '', CompletedAt: '', ReopenedBy: user.name, ReopenedAt: new Date().toISOString() });
          await pcAudit('', 'Petty Cash month reopened', pcMonthLabel(month));
          await pcLoad(true);
          render(container);
        } catch (err) { alert('Could not save: ' + err.message); }
      });
    });
    const openingBtn = body.querySelector('#pc-opening-btn');
    if (openingBtn) openingBtn.addEventListener('click', () => {
      const v = prompt(`Opening cash on hand for ${pcMonthLabel(month)} (₹).\nThis overrides the amount carried forward from the previous month (currently ${formatAmount(M.opening)}).`, M.opening);
      if (v === null) return;
      if (v.trim() === '' || isNaN(Number(v))) { alert('Please enter a number.'); return; }
      runOnce(openingBtn, 'Saving…', async () => {
        try {
          await pcSaveMonthRow(month, { OpeningBalance: Number(v) });
          await pcAudit('', 'Petty Cash opening balance set', `${pcMonthLabel(month)}: ${formatAmount(M.opening)} → ${formatAmount(Number(v))}`);
          await pcLoad(true);
          render(container);
        } catch (err) { alert('Could not save: ' + err.message); }
      });
    });
  }

  // ADDED Nov 2026 — printable monthly statement ("Details for Cash expenses"),
  // opened in a new tab and sent straight to the browser's print dialog,
  // where "Save as PDF" produces the PDF. Same approach as the Plant Rounds
  // reports. Read-only, so it's offered to everyone who can see the register.
  function printPcStatement(month, M, info) {
    const win = window.open('', '_blank');
    if (!win) { alert('Your browser blocked the print window — please allow pop-ups for this site and try again.'); return; }
    const label = pcMonthLabel(month);
    const rows = M.rows.map(e => {
      const isIn = e.EntryType === 'CashIn';
      const nDocs = pcDocUrls(e).length;
      return `<tr>
        <td>${escapeHtml(formatDateOnly(e.EntryDate))}</td>
        <td class="num">${formatAmount(e._opening)}</td>
        <td>${isIn ? '' : escapeHtml(e.InvoiceNo || '')}</td>
        <td>${escapeHtml(e.PartyName || '')}</td>
        <td>${escapeHtml(e.IncurredBy || '')}</td>
        <td>${isIn ? '<strong>Cash in</strong> — ' : ''}${escapeHtml(e.Nature || '')}</td>
        <td class="num">${isIn ? '' : formatAmount(pcAmt(e))}</td>
        <td class="num">${isIn ? formatAmount(pcAmt(e)) : ''}</td>
        <td class="num"><strong>${formatAmount(e._closing)}</strong></td>
        <td class="ctr">${nDocs ? 'Yes (' + nDocs + ')' : '—'}</td>
      </tr>`;
    }).join('');
    const status = info.completed
      ? `Confirmed complete by ${escapeHtml(info.monthRow.CompletedBy)} on ${escapeHtml(formatDate(info.monthRow.CompletedAt))}`
      : 'Not yet confirmed complete';
    win.document.write(`
      <html>
      <head>
        <title>MVOA Petty Cash — ${escapeHtml(label)}</title>
        <style>
          body { font-family: -apple-system, Arial, sans-serif; padding: 24px; color: #1f2937; }
          h1 { color: #1d4e6b; font-size: 1.3rem; margin: 0; }
          h2 { font-size: 1rem; margin: 2px 0 6px; font-weight: 600; }
          .meta { color: #6b7280; font-size: 0.82rem; margin: 0 0 12px; padding-bottom: 10px; border-bottom: 2px solid #1d4e6b; }
          .summary { display: flex; gap: 22px; margin: 0 0 12px; font-size: 0.85rem; flex-wrap: wrap; }
          .summary div span { display: block; color: #6b7280; font-size: 0.72rem; }
          table { width: 100%; border-collapse: collapse; table-layout: fixed; }
          th, td { border: 1px solid #c9d0d8; padding: 5px 6px; font-size: 0.72rem; text-align: left; word-break: break-word; vertical-align: top; }
          th { background: #eaf1f6; color: #1d4e6b; font-size: 0.66rem; text-transform: uppercase; letter-spacing: 0.02em; }
          th small { text-transform: none; font-weight: 400; display: block; color: #51606e; }
          td.num, th.num { text-align: right; } td.ctr { text-align: center; }
          tfoot td { font-weight: 700; background: #f3f6f9; }
          .sign { display: flex; justify-content: space-between; margin-top: 46px; font-size: 0.8rem; gap: 20px; }
          .sign div { border-top: 1px solid #1f2937; padding-top: 4px; width: 22%; text-align: center; }
          .back-btn { display: inline-block; margin-bottom: 16px; padding: 10px 18px; border-radius: 8px; border: none; background: #1d4e6b; color: white; font-size: 0.95rem; font-weight: 600; cursor: pointer; }
          @media print { .back-btn { display: none; } }
          @page { size: landscape; margin: 10mm; }
        </style>
      </head>
      <body>
        <button class="back-btn" id="back-to-app-btn">&larr; Back to App</button>
        <h1>MVOA</h1>
        <h2>Details for Cash expenses — ${escapeHtml(label)}</h2>
        <p class="meta">${status} · Generated ${escapeHtml(new Date().toLocaleString())} by ${escapeHtml(info.user.name)}</p>
        <div class="summary">
          <div><span>Opening cash on hand</span><strong>${formatAmount(M.opening)}</strong></div>
          <div><span>Cash in</span><strong>${formatAmount(M.cashIn)}</strong></div>
          <div><span>Expenses</span><strong>${formatAmount(M.expense)}</strong></div>
          <div><span>Closing cash on hand</span><strong>${formatAmount(M.closing)}</strong></div>
        </div>
        <table>
          <colgroup><col style="width:7%"><col style="width:9%"><col style="width:7%"><col style="width:15%"><col style="width:13%"><col style="width:20%"><col style="width:8%"><col style="width:8%"><col style="width:9%"><col style="width:6%"></colgroup>
          <thead><tr>
            <th>Date</th><th class="num">Cash on hand<small>(opening)</small></th><th>Inv No.</th><th>Name of the party<small>(bill / vendor name)</small></th>
            <th>Expense incurred by<small>(MVOA staff)</small></th><th>Nature of the expense</th>
            <th class="num">Expense<small>(INR)</small></th><th class="num">Cash in<small>(INR)</small></th><th class="num">Cash on hand<small>(closing)</small></th><th>Docs</th>
          </tr></thead>
          <tbody>${rows || `<tr><td colspan="10" style="text-align:center;">No entries recorded for ${escapeHtml(label)}.</td></tr>`}</tbody>
          <tfoot><tr><td colspan="6">Total for ${escapeHtml(label)}</td><td class="num">${formatAmount(M.expense)}</td><td class="num">${formatAmount(M.cashIn)}</td><td class="num">${formatAmount(M.closing)}</td><td></td></tr></tfoot>
        </table>
        <div class="sign"><div>Prepared by (FM)</div><div>Verified by (Treasurer)</div><div>Secretary</div><div>President</div></div>
        <script>
          window.onload = () => { window.print(); };
          document.getElementById('back-to-app-btn').addEventListener('click', () => {
            window.close();
            setTimeout(() => { document.body.innerHTML = '<p style="padding:20px;">You can close this tab/window now and return to the MVOA app in your other tab.</p>'; }, 300);
          });
        <\/script>
      </body>
      </html>`);
    win.document.close();
  }

  // Add / edit dialog. existingId null = new entry. Documents: existing
  // ones can be removed individually and new ones added (up to PC_MAX_DOCS).
  function openPcEntryDialog(existingId, container, presetMonth) {
    const existing = existingId ? pcEntriesCache.find(e => e.EntryID === existingId) : null;
    if (existingId && !existing) return;
    const real = currentPerson();
    const realTres = pcIsTreasurerLike(real);
    const user = MVOA.getUser();
    const today = todayYmd();
    let defaultDate = today;
    if (!existing && presetMonth && presetMonth !== currentMonthStr()) defaultDate = presetMonth + '-01';
    const keptUrls = existing ? pcDocUrls(existing) : [];
    const removedUrls = [];
    const pendingNew = [];
    const staffNames = [...new Set(rolesCache.map(p => p.Name).filter(Boolean))];

    const modal = document.createElement('div');
    modal.className = 'ops-qr-modal';
    modal.innerHTML = `
      <div class="ops-qr-box" style="text-align:left;max-height:90vh;overflow-y:auto;-webkit-overflow-scrolling:touch;">
        <button id="pc-dlg-close" class="btn-secondary" style="position:sticky;top:0;float:right;z-index:1;">✕ Close</button>
        <h3 style="margin-top:0;">${existing ? '✏️ Edit' : '➕ Add'} Petty Cash Entry${existing ? ' — ' + escapeHtml(existing.EntryID) : ''}</h3>
        <div style="display:flex;gap:14px;margin-bottom:10px;flex-wrap:wrap;">
          <label style="margin:0;"><input type="radio" name="pc-type" value="Expense" ${!existing || existing.EntryType !== 'CashIn' ? 'checked' : ''}> Expense</label>
          <label style="margin:0;"><input type="radio" name="pc-type" value="CashIn" ${existing && existing.EntryType === 'CashIn' ? 'checked' : ''}> Cash in</label>
        </div>
        <label>Date <input type="date" id="pc-date" max="${today}" value="${escapeHtml(existing ? String(existing.EntryDate).slice(0, 10) : defaultDate)}" style="width:100%;box-sizing:border-box;margin-bottom:8px;"></label>
        <label>Amount (₹) <input type="number" id="pc-amount" min="0" step="0.01" value="${existing ? escapeHtml(String(pcAmt(existing))) : ''}" style="width:100%;box-sizing:border-box;margin-bottom:4px;"></label>
        <p id="pc-balance-warn" style="margin:0 0 8px;color:#b3261e;font-size:0.85rem;min-height:1em;"></p>
        <div id="pc-expense-only">
          <label>Inv No. <input type="text" id="pc-inv" placeholder="Invoice / bill number, or 'No bill'" value="${escapeHtml(existing ? existing.InvoiceNo || '' : '')}" style="width:100%;box-sizing:border-box;margin-bottom:8px;"></label>
        </div>
        <label><span id="pc-party-label">Name of the party (bill / vendor name)</span> <input type="text" id="pc-party" placeholder="N.A. if not applicable" value="${escapeHtml(existing ? existing.PartyName || '' : '')}" style="width:100%;box-sizing:border-box;margin-bottom:8px;"></label>
        <div id="pc-expense-only-2">
          <label>Expense incurred by (MVOA staff name) <input type="text" id="pc-by" list="pc-staff-list" value="${escapeHtml(existing ? existing.IncurredBy || '' : '')}" style="width:100%;box-sizing:border-box;margin-bottom:8px;"></label>
          <datalist id="pc-staff-list">${staffNames.map(n => `<option value="${escapeHtml(n)}">`).join('')}</datalist>
        </div>
        <label><span id="pc-nature-label">Nature of the expense</span> <input type="text" id="pc-nature" value="${escapeHtml(existing ? existing.Nature || '' : '')}" style="width:100%;box-sizing:border-box;margin-bottom:8px;"></label>
        <p style="margin:6px 0 4px;font-weight:600;">Documents <span class="muted" style="font-weight:400;">(optional, up to ${PC_MAX_DOCS})</span></p>
        <div id="pc-kept-docs"></div>
        <div id="pc-new-chips"></div>
        <div id="pc-new-btns" style="margin-bottom:8px;"></div>
        <p class="error-text" id="pc-dlg-err" style="min-height:1em;margin:4px 0;"></p>
        <div style="display:flex;gap:8px;flex-wrap:wrap;">
          <button id="pc-dlg-save" class="btn-primary" style="margin:0;">${existing ? 'Save Changes' : 'Save Entry'}</button>
          <button id="pc-dlg-cancel" class="btn-secondary" style="margin:0;">Cancel</button>
        </div>
      </div>`;
    document.body.appendChild(modal);
    const q = (sel) => modal.querySelector(sel);
    const close = () => { if (modal.parentNode) modal.parentNode.removeChild(modal); };
    q('#pc-dlg-close').addEventListener('click', close);
    q('#pc-dlg-cancel').addEventListener('click', close);

    const typeVal = () => modal.querySelector('input[name="pc-type"]:checked').value;
    function syncType() {
      const isIn = typeVal() === 'CashIn';
      q('#pc-expense-only').style.display = isIn ? 'none' : '';
      q('#pc-expense-only-2').style.display = isIn ? 'none' : '';
      q('#pc-party-label').textContent = isIn ? 'Cash received from' : 'Name of the party (bill / vendor name)';
      q('#pc-nature-label').textContent = isIn ? 'Remarks / purpose' : 'Nature of the expense';
      checkBalance();
    }
    function checkBalance() {
      const warn = q('#pc-balance-warn');
      const amt = Number(q('#pc-amount').value) || 0;
      const date = q('#pc-date').value;
      if (typeVal() !== 'Expense' || !amt || !PC_DATE_RE.test(date)) { warn.textContent = ''; return; }
      const bal = pcBalanceAsOf(date, existing ? existing.EntryID : null);
      warn.textContent = amt > bal ? `⚠️ This is more than the cash on hand (${formatAmount(bal)}) as of that date — please double-check.` : `Cash on hand before this entry: ${formatAmount(bal)}`;
      warn.style.color = amt > bal ? '#b3261e' : '';
    }
    function renderKept() {
      const el = q('#pc-kept-docs');
      el.innerHTML = keptUrls.map((u, i) => `
        <div class="mvoa-row" style="margin-bottom:4px;">
          <span>📄 <a href="${escapeHtml(u)}" target="_blank" rel="noopener">Uploaded document ${i + 1}</a></span>
          <button class="btn-secondary pc-kept-remove" data-idx="${i}" style="padding:4px 10px;margin:0;">✕ Remove</button>
        </div>`).join('');
      el.querySelectorAll('.pc-kept-remove').forEach(btn => btn.addEventListener('click', () => {
        removedUrls.push(keptUrls.splice(parseInt(btn.dataset.idx), 1)[0]);
        renderKept();
      }));
      // New-document picker sized to whatever room is left after the kept ones.
      renderDocAttachmentPicker(modal, '#pc-new-chips', '#pc-new-btns', pendingNew, [], Math.max(0, PC_MAX_DOCS - keptUrls.length));
      if (keptUrls.length >= PC_MAX_DOCS && !pendingNew.length) {
        q('#pc-new-btns').innerHTML = `<p class="muted" style="margin:0;">Maximum ${PC_MAX_DOCS} documents — remove one to add another.</p>`;
      }
    }
    // renderDocAttachmentPicker re-renders itself when a pending one is removed/added;
    // when a kept one is removed the room changes, so renderKept() re-sizes it.
    modal.querySelectorAll('input[name="pc-type"]').forEach(r => r.addEventListener('change', syncType));
    q('#pc-amount').addEventListener('input', checkBalance);
    q('#pc-date').addEventListener('change', checkBalance);
    renderKept();
    syncType();

    const saveBtn = q('#pc-dlg-save');
    saveBtn.addEventListener('click', async () => {
      const errEl = q('#pc-dlg-err');
      errEl.textContent = '';
      const type = typeVal();
      const isIn = type === 'CashIn';
      const date = q('#pc-date').value;
      const amount = Number(q('#pc-amount').value);
      const inv = q('#pc-inv').value.trim();
      const party = q('#pc-party').value.trim();
      const by = q('#pc-by').value.trim();
      const nature = q('#pc-nature').value.trim();
      if (!PC_DATE_RE.test(date)) { errEl.textContent = 'Please choose a date.'; return; }
      if (date > todayYmd()) { errEl.textContent = 'The date cannot be in the future.'; return; }
      if (!(amount > 0)) { errEl.textContent = 'Please enter an amount greater than zero.'; return; }
      if (!isIn && !by) { errEl.textContent = 'Please enter who incurred the expense (MVOA staff name).'; return; }
      if (!nature) { errEl.textContent = isIn ? 'Please enter a remark / purpose for this cash in.' : 'Please enter the nature of the expense.'; return; }
      if (isIn && !party) { errEl.textContent = 'Please enter who the cash was received from.'; return; }
      setBtnBusy(saveBtn, 'Saving…');
      try {
        await MVOA.sheetsEnsureTab(TAB_PC_ENTRIES, PC_ENTRY_COLS);
        await pcLoad(true); // fresh view: lock state, row numbers and next ID
        const fresh = existing ? pcEntriesCache.find(e => e.EntryID === existing.EntryID) : null;
        if (existing && !fresh) throw new Error('This entry no longer exists — refresh and try again.');
        // Lock check against BOTH the old and new month: the FM may not move an entry into or out of a completed month.
        const months = [pcMonthOf(date)];
        if (fresh) months.push(pcMonthOf(fresh.EntryDate));
        if (!realTres && months.some(m => pcIsCompleted(m))) {
          throw new Error('That month has been confirmed complete and is locked — ask the Treasurer to make this change.');
        }
        const entryId = fresh ? fresh.EntryID : MVOA.nextId('PCE', pcEntriesCache.map(e => e.EntryID));
        const uploaded = [];
        for (let i = 0; i < pendingNew.length; i++) {
          uploaded.push(await MVOA.uploadPhotoToDrive(pendingNew[i].file, `${entryId}_doc${i + 1}_${pendingNew[i].name}`));
        }
        const now = new Date().toISOString();
        const row = {
          EntryID: entryId, EntryDate: date, EntryType: type,
          InvoiceNo: isIn ? '' : (inv || 'No bill'),
          PartyName: party || 'N.A.', IncurredBy: isIn ? '' : by, Nature: nature, Amount: amount,
          DocURLs: keptUrls.concat(uploaded).join('|'),
          EnteredBy: fresh ? fresh.EnteredBy : user.name, EnteredAt: fresh ? fresh.EnteredAt : now,
          EditedBy: fresh ? user.name : '', EditedAt: fresh ? now : ''
        };
        if (fresh) {
          await MVOA.sheetsUpdateRow(TAB_PC_ENTRIES, fresh.rowNumber, objToRow(PC_ENTRY_COLS, row));
          const changes = [];
          if (fresh.EntryDate !== date) changes.push(`date ${fresh.EntryDate}→${date}`);
          if (pcAmt(fresh) !== amount) changes.push(`amount ${formatAmount(pcAmt(fresh))}→${formatAmount(amount)}`);
          if ((fresh.Nature || '') !== nature) changes.push('nature');
          if ((fresh.PartyName || '') !== row.PartyName) changes.push('party');
          if (removedUrls.length || uploaded.length) changes.push(`documents (−${removedUrls.length} +${uploaded.length})`);
          await pcAudit(entryId, 'Petty Cash entry edited', changes.join('; ') || 'saved without field changes');
        } else {
          await MVOA.sheetsAppend(TAB_PC_ENTRIES, objToRow(PC_ENTRY_COLS, row));
          await pcAudit(entryId, 'Petty Cash entry added', `${type} ${formatAmount(amount)} — ${nature}`);
        }
        // Reclaim Drive space for documents the user removed — best-effort, the entry is already saved.
        for (const u of removedUrls) { try { await MVOA.deletePhotoFromDrive(u); } catch (e) { /* non-critical */ } }
        pcSelectedMonth = pcMonthOf(date);
        await pcLoad(true);
        close();
        render(container);
      } catch (e) {
        errEl.textContent = 'Could not save: ' + e.message;
        clearBtnBusy(saveBtn, existing ? 'Save Changes' : 'Save Entry');
      }
    });
  }

  // ───────────────────────────────────────────────────────────
  // Petty Cash Ledger tab — monthly Sr No/Date/Description/Expenses/
  // Replenishments/Balance itemization, with an Opening/Total/Closing
  // summary. See pettyCashSettledRows()/pettyCashAvailableMonths() above
  // for exactly which transactions this counts and why.
  // ───────────────────────────────────────────────────────────
  function renderPettyCashLedger(body, container) {
    const months = pettyCashAvailableMonths(); // newest first
    if (!pettyCashSelectedMonth || !months.includes(pettyCashSelectedMonth)) pettyCashSelectedMonth = months[0];
    const month = pettyCashSelectedMonth;
    const monthLabelFor = (m) => {
      const [y, mm] = m.split('-').map(Number);
      return new Date(y, mm - 1, 1).toLocaleDateString([], { month: 'long', year: 'numeric' });
    };
    const monthLabel = monthLabelFor(month);
    const isCurrentMonth = month === currentMonthStr();

    const settled = pettyCashSettledRows();
    const before = settled.filter(r => r.PaymentDate.slice(0, 7) < month);
    const inMonth = settled.filter(r => r.PaymentDate.slice(0, 7) === month)
      .sort((a, b) => a.PaymentDate.localeCompare(b.PaymentDate));
    const expenseSum = (list) => list.filter(r => isPettyCashPaymentRequest(r)).reduce((s, r) => s + (Number(r.Amount) || 0), 0);
    const replenishSum = (list) => list.filter(r => isReplenishmentRequest(r)).reduce((s, r) => s + (Number(r.Amount) || 0), 0);

    const openingBalance = PETTY_CASH_FLOAT_TARGET - expenseSum(before) + replenishSum(before);
    const monthExpense = expenseSum(inMonth);
    const monthReplenish = replenishSum(inMonth);
    // For the ongoing month specifically, Closing Balance is pinned to the
    // live computeFloatBalance() — the actual current balance with the FM
    // — per explicit instruction, rather than a value derived only from
    // this month's own rows. (For a fully-elapsed past month the two are
    // mathematically identical anyway, since computeFloatBalance() is just
    // the running total across every settled transaction ever — this only
    // matters as an explicit, unambiguous anchor for "today".)
    const closingBalance = isCurrentMonth ? computeFloatBalance() : (openingBalance + monthReplenish - monthExpense);

    let running = openingBalance;
    const rowsHtml = inMonth.map((r, i) => {
      const isExpense = isPettyCashPaymentRequest(r);
      const amt = Number(r.Amount) || 0;
      running += isExpense ? -amt : amt;
      const desc = r.Description || (isExpense ? 'Petty Cash Payment' : 'Petty Cash Replenishment');
      return `<tr>
        <td style="text-align:center;">${i + 1}</td>
        <td>${formatDate(r.PaymentDate)}</td>
        <td>${escapeHtml(desc)}${r.Vendor ? ` <span class="muted">— ${escapeHtml(r.Vendor)}</span>` : ''}</td>
        <td style="text-align:right;color:#b3261e;">${isExpense ? formatAmount(amt) : ''}</td>
        <td style="text-align:right;color:#1e6b33;">${!isExpense ? formatAmount(amt) : ''}</td>
        <td style="text-align:right;font-weight:600;">${formatAmount(running)}</td>
      </tr>`;
    }).join('');

    body.innerHTML = `
      <div class="card">
        <div class="mvoa-row" style="margin-bottom:14px;flex-wrap:wrap;gap:10px;align-items:center;">
          <h3 style="margin:0;">💰 Petty Cash Ledger — ${escapeHtml(monthLabel)}</h3>
          <label style="margin:0;">Month
            <select id="pc-month-select">
              ${months.map(m => `<option value="${m}" ${m === month ? 'selected' : ''}>${escapeHtml(monthLabelFor(m))}${m === months[0] ? ' (current)' : ''}</option>`).join('')}
            </select>
          </label>
        </div>
        <div style="overflow-x:auto;">
          <table class="mvoa-table">
            <thead>
              <tr>
                <th>Sr No</th><th>Date</th><th>Description</th>
                <th style="text-align:right;">Expenses</th><th style="text-align:right;">Replenishments</th><th style="text-align:right;">Balance</th>
              </tr>
            </thead>
            <tbody>
              ${rowsHtml || `<tr><td colspan="6" class="muted" style="text-align:center;">No Petty Cash transactions settled in ${escapeHtml(monthLabel)}.</td></tr>`}
            </tbody>
            <tfoot>
              <tr style="font-weight:600;border-top:2px solid #ccc;">
                <td colspan="3">Opening Balance</td>
                <td></td><td></td><td style="text-align:right;">${formatAmount(openingBalance)}</td>
              </tr>
              <tr>
                <td colspan="3">Total for ${escapeHtml(monthLabel)}</td>
                <td style="text-align:right;color:#b3261e;">${formatAmount(monthExpense)}</td>
                <td style="text-align:right;color:#1e6b33;">${formatAmount(monthReplenish)}</td>
                <td></td>
              </tr>
              <tr style="font-weight:600;border-top:2px solid #ccc;">
                <td colspan="3">Closing Balance${isCurrentMonth ? ' — current balance with FM, as of today' : ''}</td>
                <td></td><td></td><td style="text-align:right;">${formatAmount(closingBalance)}</td>
              </tr>
            </tfoot>
          </table>
        </div>
      </div>
    `;
    body.querySelector('#pc-month-select').addEventListener('change', (e) => {
      pettyCashSelectedMonth = e.target.value;
      renderPettyCashLedger(body, container);
    });
  }

  // ─── Budget Status — Category × FY: Total / Consumed / Available ─
  // Two write paths, both restricted to Treasurer/Admin:
  //   1. "Set Budget" — a category's TotalBudget is still 0 (never
  //      entered) → direct write, nothing to approve yet.
  //   2. "Revise" — a category already has a real budget → opens a
  //      proposal that needs Secretary + President + Treasurer to each
  //      individually approve (see renderBudgetRevisionsSection) before
  //      the Treasurer can apply it.
  function renderBudgetStatus(body, container) {
    const person = currentPerson();
    // Set Budget (first-time, ₹0 → real number, direct write) stays a
    // Treasurer/Admin action. Revise (already-set budget → approval
    // chain) is initiated by the Secretary/Admin instead — see
    // openReviseBudgetModal, which now also auto-records the Secretary's
    // own approval on submit.
    // Finance Permissions Matrix — a Read Only Title on the Budget tab
    // never gets Set/Revise regardless of their role.
    const canManageBudget = currentSectionCanEdit && (isTreasurerPerson(person) || isAdmin(person));
    const canInitiateRevision = currentSectionCanEdit && (isSecretaryPerson(person) || isAdmin(person));
    const fys = [...new Set(budgetsCache.map(b => b.FYYear))].sort().reverse();
    const selectedFy = fys.includes(currentFY()) ? currentFY() : (fys[0] || currentFY());
    body.innerHTML = `
      <div style="margin-bottom:12px;">
        <label>Financial Year
          <select id="fin-budget-fy">
            ${(fys.length ? fys : [currentFY()]).map(fy => `<option value="${fy}" ${fy === selectedFy ? 'selected' : ''}>${fy}</option>`).join('')}
          </select>
        </label>
      </div>
      <div id="fin-budget-table"></div>
      ${!budgetsCache.length ? `<p class="muted" style="margin-top:12px;">No budget lines set up yet — add rows to the <strong>FinanceBudgets</strong> sheet (Category, FYYear, TotalBudget) to see them here.</p>` : ''}
      <p class="muted" style="margin-top:14px;font-size:0.85rem;">Pending budget revisions and their approvals are under <strong>📝 Spend Approval → 🔄 Budget Revisions</strong>.</p>
    `;
    function draw() {
      const fy = body.querySelector('#fin-budget-fy').value;
      const rows = budgetsCache.filter(b => b.FYYear === fy);
      const tableEl = body.querySelector('#fin-budget-table');
      if (!rows.length) { tableEl.innerHTML = `<p class="muted">No budget lines for ${escapeHtml(fy)}.</p>`; return; }
      const showActionCol = canManageBudget || canInitiateRevision;
      const totals = rows.reduce((acc, b) => {
        const info = budgetInfoFor(b.Category, fy);
        acc.total += info.total; acc.consumed += info.consumed; acc.available += info.available;
        return acc;
      }, { total: 0, consumed: 0, available: 0 });
      tableEl.innerHTML = `
        <table class="mvoa-table">
          <thead>
            <tr><th>Category</th><th>Total Budget</th><th>Consumed</th><th>Available</th>${showActionCol ? '<th></th>' : ''}</tr>
            <tr style="font-weight:700;background:var(--mvoa-blue-pale,#eef2f7);position:sticky;top:0;">
              <td>Total</td>
              <td>${formatAmount(totals.total)}</td>
              <td>${formatAmount(totals.consumed)}</td>
              <td style="color:${totals.available < 0 ? '#b3261e' : 'green'};">${formatAmount(totals.available)}</td>
              ${showActionCol ? '<td></td>' : ''}
            </tr>
          </thead>
          <tbody>
            ${rows.map(b => {
              const info = budgetInfoFor(b.Category, fy);
              const overBudget = info.available < 0;
              const isSet = (Number(b.TotalBudget) || 0) > 0;
              const canActOnRow = isSet ? canInitiateRevision : canManageBudget;
              return `<tr>
                <td>${escapeHtml(b.Category)}</td>
                <td>${formatAmount(info.total)}</td>
                <td>${formatAmount(info.consumed)}</td>
                <td style="color:${overBudget ? '#b3261e' : 'green'};font-weight:700;">${formatAmount(info.available)}</td>
                ${showActionCol ? `<td>${canActOnRow ? `<button class="btn-secondary fin-budget-action-btn" data-budget-id="${escapeHtml(b.BudgetID)}" data-fy="${escapeHtml(fy)}" style="font-size:0.75rem;padding:4px 10px;">${isSet ? '✏️ Revise' : '➕ Set Budget'}</button>` : ''}</td>` : ''}
              </tr>`;
            }).join('')}
          </tbody>
        </table>`;
      tableEl.querySelectorAll('.fin-budget-action-btn').forEach(btn => {
        btn.addEventListener('click', () => {
          const b = budgetsCache.find(x => x.BudgetID === btn.dataset.budgetId);
          if (!b) return;
          const isSet = (Number(b.TotalBudget) || 0) > 0;
          if (isSet) openReviseBudgetModal(b, btn.dataset.fy, container);
          else openSetBudgetModal(b, btn.dataset.fy, container);
        });
      });
    }
    body.querySelector('#fin-budget-fy').addEventListener('change', draw);
    draw();
  }

  // ─── Budget Input (first time) — direct write, no approval needed,
  // since nothing has been submitted for anyone to revise yet. ───
  function openSetBudgetModal(budgetRow, fy, container) {
    const modal = document.createElement('div');
    modal.className = 'ops-qr-modal';
    modal.innerHTML = `
      <div class="ops-qr-box" style="text-align:left;">
        <h3 style="margin-top:0;">Set Budget — ${escapeHtml(budgetRow.Category)}</h3>
        <p class="muted" style="margin-top:0;">Financial Year ${escapeHtml(fy)}</p>
        <label>Total Budget (₹) <input id="fin-setb-amount" type="number" min="0" step="1" value="${Number(budgetRow.TotalBudget) || ''}"></label>
        <label>Notes (optional) <input id="fin-setb-notes" type="text" value="${escapeHtml(budgetRow.Notes || '')}"></label>
        <p class="error-text" id="fin-setb-error" style="display:none;"></p>
        <div class="mvoa-row" style="margin-top:14px;justify-content:flex-end;gap:8px;">
          <button id="fin-setb-cancel" class="btn-secondary">Cancel</button>
          <button id="fin-setb-save" class="btn-primary">Save</button>
        </div>
      </div>
    `;
    document.body.appendChild(modal);
    modal.querySelector('#fin-setb-cancel').addEventListener('click', () => modal.remove());
    modal.querySelector('#fin-setb-save').addEventListener('click', async () => {
      const errEl = modal.querySelector('#fin-setb-error');
      const amount = Number(modal.querySelector('#fin-setb-amount').value);
      if (!amount || amount <= 0) { errEl.textContent = 'Enter a budget amount greater than 0.'; errEl.style.display = 'block'; return; }
      const notes = modal.querySelector('#fin-setb-notes').value.trim();
      const btn = modal.querySelector('#fin-setb-save');
      setBtnBusy(btn, 'Saving…');
      try {
        const updated = Object.assign({}, budgetRow, { TotalBudget: amount, Notes: notes });
        await MVOA.sheetsUpdateRow(TAB_BUDGETS, budgetRow.rowNumber, objToRow(BUDGET_COLS, updated));
        await loadAll(true);
        modal.remove();
        render(container);
      } catch (e) {
        errEl.textContent = 'Failed: ' + e.message; errEl.style.display = 'block';
        clearBtnBusy(btn, 'Save');
      }
    });
  }

  // ─── Revise Budget (already set) — creates a proposal. Restricted to
  // Secretary/Admin to INITIATE. The Secretary's act of initiating IS
  // their approval (recorded automatically below as the 'Secretary'
  // stage row) — only President and Treasurer approve after that. The
  // remaining approvals are each gated by role in
  // renderBudgetRevisionsSection below. ───
  function openReviseBudgetModal(budgetRow, fy, container) {
    const modal = document.createElement('div');
    modal.className = 'ops-qr-modal';
    modal.innerHTML = `
      <div class="ops-qr-box" style="text-align:left;">
        <h3 style="margin-top:0;">Revise Budget — ${escapeHtml(budgetRow.Category)}</h3>
        <p class="muted" style="margin-top:0;">Financial Year ${escapeHtml(fy)} · Current: ${formatAmount(budgetRow.TotalBudget)}</p>
        <label>Proposed Total Budget (₹) <input id="fin-revb-amount" type="number" min="0" step="1"></label>
        <label>Reason for revision <input id="fin-revb-notes" type="text" placeholder="e.g. AGM-approved mid-year increase"></label>
        <p class="muted" style="font-size:0.8rem;">Submitting this records your Secretary sign-off automatically. It then needs the President AND Treasurer to approve before it can be applied.</p>
        <p class="error-text" id="fin-revb-error" style="display:none;"></p>
        <div class="mvoa-row" style="margin-top:14px;justify-content:flex-end;gap:8px;">
          <button id="fin-revb-cancel" class="btn-secondary">Cancel</button>
          <button id="fin-revb-submit" class="btn-primary">Submit for Approval</button>
        </div>
      </div>
    `;
    document.body.appendChild(modal);
    modal.querySelector('#fin-revb-cancel').addEventListener('click', () => modal.remove());
    modal.querySelector('#fin-revb-submit').addEventListener('click', async () => {
      const errEl = modal.querySelector('#fin-revb-error');
      const amount = Number(modal.querySelector('#fin-revb-amount').value);
      if (!amount || amount <= 0) { errEl.textContent = 'Enter a proposed amount greater than 0.'; errEl.style.display = 'block'; return; }
      if (amount === (Number(budgetRow.TotalBudget) || 0)) { errEl.textContent = 'Proposed amount is the same as the current budget.'; errEl.style.display = 'block'; return; }
      const notes = modal.querySelector('#fin-revb-notes').value.trim();
      const btn = modal.querySelector('#fin-revb-submit');
      setBtnBusy(btn, 'Submitting…');
      try {
        const user = MVOA.getUser();
        const existingIds = budgetRevisionsCache.map(r => r.RevisionID);
        const revisionId = MVOA.nextId('BREV', existingIds);
        const now = new Date().toISOString();
        const row = {
          RevisionID: revisionId, Category: budgetRow.Category, FYYear: fy,
          CurrentBudget: Number(budgetRow.TotalBudget) || 0, ProposedBudget: amount,
          Notes: notes, RequestedBy: user.name, RequestedDate: now,
          Status: 'PendingApproval', AppliedDate: '', AppliedBy: ''
        };
        await MVOA.sheetsAppend(TAB_BUDGET_REVISIONS, objToRow(BUDGET_REVISION_COLS, row));
        // The Secretary's initiation IS their approval — record it now so
        // the chain opens straight to President, no separate self-approve
        // click needed.
        const approvalRows = await MVOA.sheetsRead(TAB_BUDGET_APPROVALS).catch(() => []);
        const existingApprovalIds = approvalRows.slice(1).map(r => r[0]);
        const approvalRow = {
          ApprovalID: MVOA.nextId('BAPR', existingApprovalIds), RequestID: revisionId, ApproverName: user.name,
          ApproverRole: user.role || '', Stage: 'Secretary', Decision: 'Approved', Comment: '', Timestamp: now
        };
        await MVOA.sheetsAppend(TAB_BUDGET_APPROVALS, objToRow(APPROVAL_COLS, approvalRow));
        await loadAll(true);
        modal.remove();
        render(container);
      } catch (e) {
        errEl.textContent = 'Failed: ' + e.message; errEl.style.display = 'block';
        clearBtnBusy(btn, 'Submit for Approval');
      }
    });
  }

  // ─── Pending Budget Revisions — lives under Spend Approval (not
  // Budget) so the approval chain sits alongside the rest of the
  // approval work. The Secretary's stage is recorded automatically when
  // they initiate (see openReviseBudgetModal), so President and
  // Treasurer each approve their own remaining stage (role matched via
  // roleMatchesToken, same as the Schedule D payment chain); once both
  // are done, Treasurer/Admin gets an "Apply" button that writes
  // ProposedBudget into FinanceBudgets.
  async function renderBudgetRevisionsSection(el, container, person, canManageBudget) {
    const active = budgetRevisionsCache.filter(r => r.Status !== 'Applied');
    if (!active.length) { el.innerHTML = `<h3 style="margin:0 0 10px;color:var(--mvoa-blue);">🔄 Pending Budget Revisions</h3><p class="muted">No pending budget revisions.</p>`; return; }
    el.innerHTML = `<h3 style="margin:0 0 10px;color:var(--mvoa-blue);">🔄 Pending Budget Revisions</h3><p class="muted">Loading…</p>`;
    let allApprovals = [];
    try {
      const rows = await MVOA.sheetsRead(TAB_BUDGET_APPROVALS);
      allApprovals = rows.slice(1).map((r, i) => rowToObj(APPROVAL_COLS, r, i + 2));
    } catch (e) { /* FinanceBudgetApprovals tab not created yet, or a transient read error — render with no votes recorded rather than breaking the whole screen */ }
    // Element may have been replaced by a subsequent render() while this
    // async load was in flight (e.g. user switched tabs) — bail rather
    // than write into a detached node.
    if (!document.body.contains(el)) return;

    el.innerHTML = `<h3 style="margin:0 0 10px;color:var(--mvoa-blue);">🔄 Pending Budget Revisions</h3>` + active.map(rev => {
      const approvals = allApprovals.filter(a => a.RequestID === rev.RevisionID);
      const state = computeBudgetRevisionState(rev, approvals);
      const steps = BUDGET_REVISION_STAGE_ORDER.map(stage => ({
        stage, done: approvals.some(a => a.Stage === stage && a.Decision === 'Approved')
      }));
      const canActOnCurrentStage = currentSectionCanEdit && !state.rejected && !state.fullyApproved && state.stage &&
        roleMatchesToken(person, BUDGET_REVISION_STAGE_ROLE_TOKEN[state.stage]);
      return `
        <div class="card" style="max-width:600px;margin:0 0 14px 0;">
          <div class="mvoa-row">
            <strong>${escapeHtml(rev.Category)} — FY ${escapeHtml(rev.FYYear)}</strong>
            ${state.rejected ? MVOA.statusBadgeHtml('Rejected') : state.fullyApproved ? MVOA.statusBadgeHtml('Approved') : MVOA.statusBadgeHtml('Pending')}
          </div>
          <p style="margin:6px 0;">${formatAmount(rev.CurrentBudget)} → <strong>${formatAmount(rev.ProposedBudget)}</strong></p>
          ${rev.Notes ? `<p class="muted" style="margin:0 0 6px;font-size:0.85rem;">${escapeHtml(rev.Notes)}</p>` : ''}
          <p class="muted" style="margin:0 0 8px;font-size:0.75rem;">Requested by ${escapeHtml(rev.RequestedBy)} · ${formatDate(rev.RequestedDate)}</p>
          <div class="mvoa-row" style="gap:14px;flex-wrap:wrap;margin-bottom:8px;">
            ${steps.map(s => `<span style="font-size:0.8rem;">${s.done ? '✅' : '⬜️'} ${escapeHtml(s.stage)}</span>`).join('')}
          </div>
          ${canActOnCurrentStage ? `
            <div class="mvoa-row" style="gap:8px;">
              <button class="btn-primary fin-budrev-approve" data-revision-id="${escapeHtml(rev.RevisionID)}" data-stage="${state.stage}">✅ Approve (${escapeHtml(state.stage)})</button>
              <button class="btn-secondary fin-budrev-reject" data-revision-id="${escapeHtml(rev.RevisionID)}" data-stage="${state.stage}">✕ Reject</button>
            </div>
          ` : ''}
          ${state.fullyApproved && canManageBudget ? `<button class="btn-primary fin-budrev-apply" data-revision-id="${escapeHtml(rev.RevisionID)}" style="margin-top:6px;">💾 Apply Revised Budget</button>` : ''}
          <p class="fin-budrev-error error-text" data-revision-id="${escapeHtml(rev.RevisionID)}" style="display:none;"></p>
        </div>
      `;
    }).join('');

    el.querySelectorAll('.fin-budrev-approve, .fin-budrev-reject').forEach(btn => {
      const decision = btn.classList.contains('fin-budrev-approve') ? 'Approved' : 'Rejected';
      btn.addEventListener('click', () => runOnce(btn, decision === 'Approved' ? 'Approving…' : 'Rejecting…',
        () => decideBudgetRevision(btn.dataset.revisionId, btn.dataset.stage, decision, container)));
    });
    el.querySelectorAll('.fin-budrev-apply').forEach(btn => {
      btn.addEventListener('click', () => runOnce(btn, 'Applying…', () => applyBudgetRevision(btn.dataset.revisionId, container)));
    });
  }

  async function decideBudgetRevision(revisionId, stage, decision, container) {
    const errEl = document.querySelector(`.fin-budrev-error[data-revision-id="${revisionId}"]`);
    try {
      const user = MVOA.getUser();
      const approvalRows = await MVOA.sheetsRead(TAB_BUDGET_APPROVALS, true);
      const existingIds = approvalRows.slice(1).map(r => r[0]);
      const approvalId = MVOA.nextId('BAPR', existingIds);
      const row = {
        ApprovalID: approvalId, RequestID: revisionId, ApproverName: user.name, ApproverRole: user.role || '',
        Stage: stage, Decision: decision, Comment: '', Timestamp: new Date().toISOString()
      };
      await MVOA.sheetsAppend(TAB_BUDGET_APPROVALS, objToRow(APPROVAL_COLS, row));
      await loadAll(true);
      render(container);
    } catch (e) {
      if (errEl) { errEl.textContent = 'Failed: ' + e.message; errEl.style.display = 'block'; }
    }
  }

  async function applyBudgetRevision(revisionId, container) {
    const errEl = document.querySelector(`.fin-budrev-error[data-revision-id="${revisionId}"]`);
    try {
      const rev = budgetRevisionsCache.find(r => r.RevisionID === revisionId);
      if (!rev) return;
      const budgetRow = budgetsCache.find(b => b.Category === rev.Category && b.FYYear === rev.FYYear);
      if (!budgetRow) { if (errEl) { errEl.textContent = `No matching FinanceBudgets row found for ${rev.Category} / ${rev.FYYear}.`; errEl.style.display = 'block'; } return; }
      const user = MVOA.getUser();
      const updatedBudget = Object.assign({}, budgetRow, { TotalBudget: Number(rev.ProposedBudget) || 0 });
      await MVOA.sheetsUpdateRow(TAB_BUDGETS, budgetRow.rowNumber, objToRow(BUDGET_COLS, updatedBudget));
      const updatedRev = Object.assign({}, rev, { Status: 'Applied', AppliedDate: new Date().toISOString(), AppliedBy: user.name });
      await MVOA.sheetsUpdateRow(TAB_BUDGET_REVISIONS, rev.rowNumber, objToRow(BUDGET_REVISION_COLS, updatedRev));
      await loadAll(true);
      render(container);
    } catch (e) {
      if (errEl) { errEl.textContent = 'Failed: ' + e.message; errEl.style.display = 'block'; }
    }
  }

  // ─── Contracts registry — list + one form used for BOTH registering a
  // brand-new agreement going forward AND backfilling an existing one.
  // Same form either way; the only difference is whether ApprovedRequestID
  // gets pre-filled (a fresh Schedule B/C approval) or left blank (a
  // legacy agreement that predates the app). ───────────────────────
  let contractsSubView = 'list'; // 'list' | 'form'
  let contractFormPrefill = null;

  // ADDED Dec 2026 — contract deletion, per explicit request: "Contract
  // deletion can be done by FM, Secretary, President". Admins (developer)
  // keep the usual override. Still requires normal Edit access to the
  // Finance section (so a Read Only person, or an admin using View As,
  // cannot delete). A contract that payment requests are already linked to
  // is NOT deleted — that would leave those payments pointing at nothing —
  // the user is told to set its Status to Terminated instead.
  function canDeleteContracts() {
    if (!currentSectionCanEdit || isViewingAs()) return false;
    const p = currentPerson();
    return pcIsFm(p) || isSecretaryPerson(p) || isPresidentPerson(p) || isAdmin(p);
  }
  async function deleteContract(contractId, body, container) {
    const c = contractsCache.find(x => x.ContractID === contractId);
    if (!c) return;
    if (!canDeleteContracts()) { alert('Only the FM, Secretary or President can delete a contract.'); return; }
    const linked = requestsCache.filter(r => r.ContractID === contractId);
    if (linked.length) {
      alert(`This contract can't be deleted — ${linked.length} payment request(s) are linked to it (${linked.slice(0, 3).map(r => r.RequestID).join(', ')}${linked.length > 3 ? ', …' : ''}).\n\nTo stop it being used, edit the contract and set its Status to Terminated instead.`);
      return;
    }
    if (!confirm(`Delete this contract?\n\n${c.Vendor || '(no vendor)'} — ${c.Nature || c.Category || ''}\n${c.ContractID}\n\nThis cannot be undone.`)) return;
    try {
      // Re-read fresh so the row number is current even if rows were
      // added or removed since the list was loaded.
      const rows = await MVOA.sheetsRead(TAB_CONTRACTS, true);
      const idx = rows.findIndex((r, i) => i > 0 && r[0] === contractId);
      if (idx < 0) throw new Error('This contract no longer exists — it may already have been deleted.');
      await MVOA.sheetsDeleteRows(TAB_CONTRACTS, [idx + 1]);
      try {
        const u = MVOA.getUser();
        await MVOA.logAudit({ module: 'Finance', requestId: contractId, eventType: 'Contract deleted', comment: `${c.Vendor || ''} — ${c.Nature || c.Category || ''} (by ${u.name})`, statusAfter: '' });
      } catch (e) { /* best-effort */ }
      await loadAll(true);
      renderContractsList(body, container);
    } catch (e) {
      alert('Could not delete contract: ' + e.message);
    }
  }

  function renderContractsList(body, container) {
    contractsSubView = 'list';
    const rows = contractsCache.slice().sort((a, b) => (a.Vendor || '').localeCompare(b.Vendor || ''));
    body.innerHTML = `
      <div style="margin-bottom:12px;">
        ${currentSectionCanEdit ? `<button id="fin-add-contract-btn" class="btn-primary">+ Add Contract</button>` : `<p class="muted" style="margin:0;">👁️ Read only — you can't add or edit contracts.</p>`}
      </div>
      ${rows.length ? `<div id="fin-contracts-table"></div>` : `<p class="muted">No contracts registered yet. Use "+ Add Contract" to register a new agreement, or backfill your existing ones (AMC contracts, utility accounts, insurance policies).</p>`}
    `;
    if (currentSectionCanEdit) body.querySelector('#fin-add-contract-btn').addEventListener('click', () => {
      contractFormPrefill = null;
      contractsSubView = 'form';
      renderContractForm(body, container);
    });
    if (rows.length) {
      const today = new Date(); today.setHours(0, 0, 0, 0);
      // Vendor and Category stay pinned on the left (position:sticky with
      // an explicit left offset per column, same technique used for
      // Attendance's Name/Agency columns) while the rest of the row
      // scrolls horizontally underneath — and the header row pins to the
      // top the same way. Every column gets matching width/min-width/
      // max-width plus white-space:normal so long text (a long Vendor
      // name, a wordy Nature description) wraps onto a 2nd/3rd line
      // inside its own column instead of forcing the table wider — that's
      // what keeps this usable on a phone, where without it Vendor+
      // Category alone used to eat the whole visible width before you
      // ever reached Nature.
      // NOTE: deliberately NOT table-layout:fixed (with or without a
      // <colgroup>) — tested in isolation and found to badly corrupt
      // column widths specifically when combined with position:sticky
      // (Chromium rendering bug: the column right after two consecutive
      // sticky columns renders with a phantom gap and character-by-
      // character wrapping). Default (auto) table layout plus explicit
      // width on every cell achieves the identical fixed-width, wrapped
      // look without tripping that bug. box-sizing:border-box makes the
      // declared width the actual rendered width (padding/border
      // included) so the left offsets below line up exactly.
      const VENDOR_COL_W = 100, CATEGORY_COL_W = 100, NATURE_COL_W = 150,
            VALIDTO_COL_W = 80, STATUS_COL_W = 75, ACTION_COL_W = 64 + (canDeleteContracts() ? 40 : 0);
      const colCell = (w) => `box-sizing:border-box;width:${w}px;min-width:${w}px;max-width:${w}px;white-space:normal;word-break:break-word;overflow-wrap:anywhere;`;
      body.querySelector('#fin-contracts-table').innerHTML = `
        <div style="overflow:auto;max-height:65vh;border:1px solid #e0e0e0;border-radius:8px;">
        <table class="mvoa-table" style="border-collapse:collapse;">
          <thead>
            <tr>
              <th style="position:sticky;top:0;left:0;z-index:3;background:#eef2f6;${colCell(VENDOR_COL_W)}">Vendor</th>
              <th style="position:sticky;top:0;left:${VENDOR_COL_W}px;z-index:3;background:#eef2f6;${colCell(CATEGORY_COL_W)}">Category</th>
              <th style="position:sticky;top:0;z-index:2;background:#eef2f6;${colCell(NATURE_COL_W)}">Nature</th>
              <th style="position:sticky;top:0;z-index:2;background:#eef2f6;${colCell(VALIDTO_COL_W)}">Valid To</th>
              <th style="position:sticky;top:0;z-index:2;background:#eef2f6;${colCell(STATUS_COL_W)}">Status</th>
              ${currentSectionCanEdit ? `<th style="position:sticky;top:0;z-index:2;background:#eef2f6;${colCell(ACTION_COL_W)}"></th>` : ''}
            </tr>
          </thead>
          <tbody>
            ${rows.map(c => {
              const expired = c.EndDate && new Date(c.EndDate) < today;
              const terminated = String(c.Status).toLowerCase() === 'terminated';
              return `<tr>
                <td style="position:sticky;left:0;z-index:1;background:#fff;${colCell(VENDOR_COL_W)}">${escapeHtml(c.Vendor)}</td>
                <td style="position:sticky;left:${VENDOR_COL_W}px;z-index:1;background:#fff;${colCell(CATEGORY_COL_W)}">${escapeHtml(c.Category)}</td>
                <td style="${colCell(NATURE_COL_W)}">${escapeHtml(c.Nature)}</td>
                <td style="${colCell(VALIDTO_COL_W)}">${c.EndDate ? escapeHtml(c.EndDate) : 'Open-ended'}</td>
                <td style="${colCell(STATUS_COL_W)}color:${(expired || terminated) ? '#b3261e' : 'green'};font-weight:600;">${terminated ? 'Terminated' : expired ? 'Expired' : 'Active'}</td>
                ${currentSectionCanEdit ? `<td style="${colCell(ACTION_COL_W)}text-align:center;"><button class="btn-secondary fin-edit-contract-btn" data-contract-id="${escapeHtml(c.ContractID)}" style="font-size:0.7rem;padding:4px 6px;">✏️ Edit</button>${canDeleteContracts() ? ` <button class="btn-secondary fin-delete-contract-btn" data-contract-id="${escapeHtml(c.ContractID)}" title="Delete contract" style="font-size:0.7rem;padding:4px 6px;margin-top:4px;color:#b3261e;border-color:#b3261e;">🗑️ Delete</button>` : ''}</td>` : ''}
              </tr>`;
            }).join('')}
          </tbody>
        </table>
        </div>`;
      if (currentSectionCanEdit) body.querySelectorAll('.fin-edit-contract-btn').forEach(btn => {
        btn.addEventListener('click', () => {
          const c = contractsCache.find(x => x.ContractID === btn.dataset.contractId);
          if (!c) return;
          contractFormPrefill = Object.assign({}, c); // full existing row, including rowNumber/ContractID — see doSubmitContract's edit-vs-create branch
          contractsSubView = 'form';
          renderContractForm(body, container);
        });
      });
      if (canDeleteContracts()) body.querySelectorAll('.fin-delete-contract-btn').forEach(btn => {
        btn.addEventListener('click', () => deleteContract(btn.dataset.contractId, body, container));
      });
    }
  }

  function renderContractForm(body, container) {
    if (!currentSectionCanEdit) { renderContractsList(body, container); return; }
    contractsSubView = 'form';
    const p = contractFormPrefill || {};
    const isEdit = !!p.rowNumber;
    const categories = contractCategories(); // every real spend-approval category, PLUS the Contracts-only "Salaries" option — see contractCategories()
    body.innerHTML = `
      <button id="fin-contract-back-btn" class="btn-secondary" style="margin-bottom:12px;">← Back to Contracts</button>
      <div class="card" style="max-width:560px;margin:0;">
        ${isEdit ? `<p class="muted" style="margin:0 0 10px;">Editing contract for ${escapeHtml(p.Vendor || '')} (${escapeHtml(p.ContractID || '')}).</p>`
          : (p.ApprovedRequestID ? `<p class="muted" style="margin:0 0 10px;">Registering the agreement just approved as ${escapeHtml(p.ApprovedRequestID)}.</p>` : '')}
        <label>Category
          <select id="fc-category">
            <option value="">— Select —</option>
            ${categories.map(c => `<option value="${escapeHtml(c)}" ${c === p.Category ? 'selected' : ''}>${escapeHtml(c)}</option>`).join('')}
          </select>
        </label>
        <label>Vendor <input id="fc-vendor" type="text" value="${escapeHtml(p.Vendor || '')}"></label>
        <label>Vendor Details <input id="fc-vendordetails" type="text" placeholder="Phone, contact person, account/consumer no. etc." value="${escapeHtml(p.VendorDetails || '')}"></label>
        <label>Nature of Contract <input id="fc-nature" type="text" placeholder="e.g. Annual AMC - DG Set" value="${escapeHtml(p.Nature || '')}"></label>
        <label>PO / Work Order Number <input id="fc-po" type="text" value="${escapeHtml(p.PO_WO_Number || '')}"></label>
        <label>Policy Number <input id="fc-policy" type="text" placeholder="For Insurance — leave blank otherwise" value="${escapeHtml(p.PolicyNumber || '')}"></label>
        <label>Start Date <input id="fc-start" type="date" value="${escapeHtml(p.StartDate || '')}"></label>
        <label>End Date <input id="fc-end" type="date" value="${escapeHtml(p.EndDate || '')}"></label>
        <p class="muted" style="margin:-8px 0 10px;">Leave End Date blank for an open-ended commitment (e.g. an ongoing utility account with no fixed expiry) — it will never be flagged as expiring.</p>
        <label>Status
          <select id="fc-status">
            <option value="Active" ${(p.Status || 'Active') === 'Active' ? 'selected' : ''}>Active</option>
            <option value="Terminated" ${p.Status === 'Terminated' ? 'selected' : ''}>Terminated</option>
          </select>
        </label>
        <label>Notes <textarea id="fc-notes" rows="2">${escapeHtml(p.Notes || '')}</textarea></label>
        <button id="fc-submit-btn" class="btn-primary">${isEdit ? 'Update Contract' : 'Save Contract'}</button>
        <p class="error-text" id="fc-form-error"></p>
      </div>
    `;
    body.querySelector('#fin-contract-back-btn').addEventListener('click', () => { contractFormPrefill = null; renderContractsList(body, container); });
    body.querySelector('#fc-submit-btn').addEventListener('click', () => submitContract(body, container, p.ApprovedRequestID || ''));
  }

  let isContractSubmitting = false;
  async function submitContract(body, container, approvedRequestId) {
    if (isContractSubmitting) return;
    isContractSubmitting = true;
    try { await doSubmitContract(body, container, approvedRequestId); }
    finally { isContractSubmitting = false; }
  }

  async function doSubmitContract(body, container, approvedRequestId) {
    const submitBtn = body.querySelector('#fc-submit-btn');
    const errEl = body.querySelector('#fc-form-error');
    errEl.textContent = '';
    const val = id => body.querySelector(id).value.trim();
    const category = val('#fc-category');
    const vendor = val('#fc-vendor');
    if (!category) { errEl.textContent = 'Please select a Category.'; return; }
    if (!vendor) { errEl.textContent = 'Please enter a Vendor.'; return; }

    const isEdit = !!(contractFormPrefill && contractFormPrefill.rowNumber);
    setBtnBusy(submitBtn, isEdit ? 'Updating…' : 'Saving…');

    const existingIds = contractsCache.map(c => c.ContractID);
    const contractId = isEdit ? contractFormPrefill.ContractID : MVOA.nextId('AGR', existingIds);
    const row = {
      ContractID: contractId, Category: category, Vendor: vendor,
      VendorDetails: val('#fc-vendordetails'), Nature: val('#fc-nature'),
      PO_WO_Number: val('#fc-po'), PolicyNumber: val('#fc-policy'),
      StartDate: val('#fc-start'), EndDate: val('#fc-end'),
      Status: val('#fc-status') || 'Active',
      ApprovedRequestID: (isEdit ? contractFormPrefill.ApprovedRequestID : approvedRequestId) || '',
      Notes: val('#fc-notes')
    };

    try {
      await MVOA.sheetsEnsureTab(TAB_CONTRACTS, CONTRACT_COLS);
      if (isEdit) {
        await MVOA.sheetsUpdateRow(TAB_CONTRACTS, contractFormPrefill.rowNumber, objToRow(CONTRACT_COLS, row));
      } else {
        await MVOA.sheetsAppend(TAB_CONTRACTS, objToRow(CONTRACT_COLS, row));
      }
    } catch (e) {
      errEl.textContent = 'Could not save contract: ' + e.message;
      clearBtnBusy(submitBtn, isEdit ? 'Update Contract' : 'Save Contract');
      return;
    }

    await loadAll(true);
    contractFormPrefill = null;
    renderContractsList(body, container);
  }

  // Newest RequestedDate first; ties (and any unparseable date) fall back to
  // RequestID descending so the order is always stable and deterministic.
  function compareRequestedDesc(a, b) {
    const ta = Date.parse(a.RequestedDate), tb = Date.parse(b.RequestedDate);
    if (!isNaN(ta) && !isNaN(tb) && ta !== tb) return tb - ta;
    if (isNaN(ta) !== isNaN(tb)) return isNaN(ta) ? 1 : -1; // undated rows sink to the bottom
    return String(b.RequestID || '').localeCompare(String(a.RequestID || ''), undefined, { numeric: true });
  }
  function escapeHtml(s) {
    return String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
  }
  function formatDate(iso) {
    if (!iso) return '';
    const d = new Date(iso);
    return isNaN(d) ? iso : d.toLocaleDateString() + ' ' + d.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
  }
  // Explicit dd-mm-yyyy HH:mm (24-hour), independent of whoever's browser
  // is doing the formatting. Used for the Expense Sheet's "Approved By"/
  // "Passed By"/"Date" stamps specifically — those get written ONCE, as
  // plain text, at the moment someone clicks a button, and
  // toLocaleDateString()/toLocaleTimeString() with no locale argument
  // silently follow THAT PERSON's own browser settings. That's exactly
  // why "Approved By" and "Passed By" on the same Expense Sheet row could
  // show two different date orderings for the same day (e.g. "2/9/2026"
  // vs "9/2/2026"), or one in 12-hour AM/PM and another in 24-hour — not
  // a display preference difference, a genuine ambiguity baked into the
  // sheet. The time component was added Sept 2026 so the Payment release
  // trail (renderRequestTrailHtml) can show the same "on <date> <time>"
  // precision the Approval trail above it already has, via formatDate().
  // Pass a Date object (or nothing, for "now") — never an already-
  // formatted string.
  function formatStampDate(date) {
    const d = date || new Date();
    if (isNaN(d)) return '';
    return `${String(d.getDate()).padStart(2, '0')}-${String(d.getMonth() + 1).padStart(2, '0')}-${d.getFullYear()} ${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`;
  }
  // ADDED Oct 2026 — displays a plain yyyy-mm-dd value (e.g.
  // PaymentReleaseDate, straight from an <input type="date">) as
  // dd-mm-yyyy with no time component. formatDate() would technically
  // "work" here too (new Date('2026-10-23') parses fine), but it always
  // appends a time via toLocaleTimeString() — midnight, since a bare date
  // string carries none — which reads as a fabricated timestamp for
  // something that was only ever a date. Falls back to the raw string for
  // anything that isn't a clean yyyy-mm-dd.
  function formatDateOnly(ymd) {
    if (!ymd) return '';
    const m = /^(\d{4})-(\d{2})-(\d{2})/.exec(ymd);
    return m ? `${m[3]}-${m[2]}-${m[1]}` : ymd;
  }
  // ADDED Oct 2026 — default value for the "Date of Release of Payment"
  // picker (see disbursePayment) in the native <input type="date"> format
  // (yyyy-mm-dd), in the Disbursement Officer's own local time rather
  // than UTC (toISOString().slice(0,10) would roll over to the wrong
  // calendar day for anyone west of UTC late at night).
  function todayYmd() {
    const d = new Date();
    return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
  }
  function formatKB(bytes) {
    return bytes > 1024 * 1024 ? (bytes / (1024 * 1024)).toFixed(1) + ' MB' : Math.round((bytes||0) / 1024) + ' KB';
  }
  function formatAmount(n) {
    const num = Number(n) || 0;
    return '₹' + num.toLocaleString('en-IN');
  }

  // ───────────────────────────────────────────────────────────
  // runOnce() — shared "processing" guard for every submission button
  // in this module (approve/reject/send-back, submitting a new request,
  // Release Payment, Treasurer Approve/Send Back, Resubmit, etc.). Disables
  // the clicked button immediately (so a fast double-click or a slow
  // network round-trip can't submit the same action twice) and swaps its
  // label for a small spinning graphic + busy text, so it's visually
  // obvious the app is working rather than looking like the click didn't
  // register. Only re-enables the button if it's still attached to the
  // DOM and still disabled once the action settles — i.e. only on
  // failure; a successful action normally re-renders and replaces this
  // exact button node, so there's nothing left to re-enable.
  let finSpinnerStyleInjected = false;
  function ensureSpinnerStyle() {
    if (finSpinnerStyleInjected || document.getElementById('fin-spinner-style')) { finSpinnerStyleInjected = true; return; }
    const style = document.createElement('style');
    style.id = 'fin-spinner-style';
    style.textContent = `
      @keyframes finSpin { to { transform: rotate(360deg); } }
      .fin-btn-spinner {
        display:inline-block; width:0.85em; height:0.85em; margin-right:7px;
        border:2px solid rgba(255,255,255,0.45); border-top-color:#fff;
        border-radius:50%; animation:finSpin 0.6s linear infinite;
        vertical-align:-0.15em;
      }
      .fin-btn-spinner.fin-spinner-dark {
        border-color:rgba(0,0,0,0.25); border-top-color:rgba(0,0,0,0.75);
      }
    `;
    document.head.appendChild(style);
    finSpinnerStyleInjected = true;
  }
  function runOnce(btn, busyText, action) {
    if (!btn || btn.disabled) return; // already in flight — ignore a redundant click
    ensureSpinnerStyle();
    const original = btn.innerHTML;
    const dark = btn.classList.contains('btn-secondary');
    btn.disabled = true;
    btn.innerHTML = `<span class="fin-btn-spinner${dark ? ' fin-spinner-dark' : ''}"></span>${escapeHtml(busyText)}`;
    const reset = () => { if (document.body.contains(btn) && btn.disabled) { btn.disabled = false; btn.innerHTML = original; } };
    try {
      Promise.resolve(action()).then(reset, reset);
    } catch (e) {
      reset();
    }
  }
  // For the handful of submit buttons that need their own validation
  // BEFORE going busy (so a bad input shows an error without ever
  // disabling the button) — same spinner/disable treatment as runOnce,
  // just split into two calls instead of wrapping the whole action.
  function setBtnBusy(btn, busyText) {
    if (!btn) return;
    ensureSpinnerStyle();
    if (btn.dataset.finOriginal === undefined) btn.dataset.finOriginal = btn.innerHTML;
    const dark = btn.classList.contains('btn-secondary');
    btn.disabled = true;
    btn.innerHTML = `<span class="fin-btn-spinner${dark ? ' fin-spinner-dark' : ''}"></span>${escapeHtml(busyText)}`;
  }
  function clearBtnBusy(btn, fallbackText) {
    if (!btn) return;
    btn.disabled = false;
    btn.innerHTML = btn.dataset.finOriginal !== undefined ? btn.dataset.finOriginal : escapeHtml(fallbackText || '');
    delete btn.dataset.finOriginal;
  }

  // ───────────────────────────────────────────────────────────
  // Rule resolution — turns (category, budgetStatus, amount) into
  // the applicable FinanceApprovalRules row, data-driven from the
  // DoFA matrix rather than hardcoded thresholds.
  // ───────────────────────────────────────────────────────────
  function selectableCategories() {
    // Petty Cash is no longer raised through Spend Approval (Nov 2026) — it
    // is recorded in the Petty Cash register instead.
    return [...new Set(rulesCache.filter(r => r.RuleID !== 'R03' && r.ExpenseCategory !== 'Petty Cash').map(r => r.ExpenseCategory))].sort((a, b) => a.localeCompare(b));
  }

  // Categories offered on the Contracts form specifically — everything
  // selectableCategories() offers (so a Contract can still be registered
  // against any real spend-approval category, e.g. an AMC), PLUS a fixed
  // "Salaries" option that deliberately has NO row in FinanceApprovalRules.
  // Salaries is for registering a per-person staffing/payroll agreement as
  // a Contract only — it must never appear as a raisable Spend Approval
  // category, so it's added here in code rather than via a sheet row.
  // Once registered, these show up as ordinary Contracts (Category =
  // "Salaries") that the Payment Request form's "Link to an existing
  // Contract" picker can surface per-person — wire a Payment Type's
  // SpendCategory (FinancePaymentRules) to "Salaries" to have it filter to
  // just these when processing a salary payment.
  const CONTRACT_ONLY_CATEGORIES = ['Salaries'];
  function contractCategories() {
    return [...new Set([...selectableCategories(), ...CONTRACT_ONLY_CATEGORIES])].sort((a, b) => a.localeCompare(b));
  }

  function budgetStatusOptionsFor(category) {
    const opts = [...new Set(rulesCache.filter(r => r.ExpenseCategory === category && r.RuleID !== 'R03').map(r => r.BudgetStatus))];
    const real = opts.filter(o => o === 'Budgeted' || o === 'Unbudgeted');
    return real.length > 1 ? real.sort((a, b) => a.localeCompare(b)) : null; // null = no selector needed, rule doesn't branch on budget status
  }

  // Bug found in testing: a category whose rule never branches into
  // Budgeted/Unbudgeted tiers (budgetStatusOptionsFor returns null, so no
  // selector is shown — true of most categories: AMCs, utilities,
  // Security Services, Garbage/Sewage/Pool, Water Tanker Supply,
  // Miscellaneous, etc.) was having its submitted requests saved with
  // BudgetStatus '' (blank) rather than 'Budgeted'. Since budgetInfoFor's
  // Consumed sum only counts rows tagged exactly 'Budgeted', this meant
  // every one of those categories silently never accumulated consumption
  // against their real FinanceBudgets line, and the New Request form's
  // "Budget Available" preview never showed at all for them (it gates on
  // the same 'Budgeted' tag) — even though a budget line genuinely
  // exists for almost all of them. A blank BudgetStatus on a single-tier
  // rule was never meant to mean "don't track this against budget" — it
  // just means the category never needed a Budgeted/Unbudgeted CHOICE.
  // Only a rule explicitly tagged 'Unbudgeted' (no matching 'Budgeted'
  // tier at all — rare, but keeps a true one-off Unbudgeted-only category
  // correctly excluded) opts out; anything else defaults to 'Budgeted'.
  function effectiveBudgetStatus(selectorValue, rule) {
    if (selectorValue) return selectorValue; // an explicit dual-tier choice always wins
    return (rule && rule.BudgetStatus === 'Unbudgeted') ? '' : 'Budgeted';
  }

  function resolveRule(category, budgetStatus, amount, pettyCashType) {
    const amt = Number(amount) || 0;
    const candidates = rulesCache.filter(r =>
      r.ExpenseCategory === category && r.RuleID !== 'R03' &&
      (!budgetStatus || !r.BudgetStatus || r.BudgetStatus === budgetStatus || r.BudgetStatus.indexOf('/') !== -1) &&
      // Petty Cash rows carry a PettyCashType (Expense/Replenishment); every
      // other category leaves it blank, so this filter is a no-op for them.
      (!r.PettyCashType || r.PettyCashType === pettyCashType)
    );
    const match = candidates.find(r => {
      const min = Number(r.MinAmount) || 0;
      const max = (r.MaxAmount === '' || r.MaxAmount === null || r.MaxAmount === undefined) ? Infinity : Number(r.MaxAmount);
      return amt >= min && amt <= max;
    });
    if (match) return { blocked: false, rule: match };

    // Petty Cash Expense over the float ceiling is explicitly blocked (R03)
    if (category === 'Petty Cash' && pettyCashType === 'Expense') {
      const blockRule = rulesCache.find(r => r.RuleID === 'R03');
      if (blockRule && amt >= (Number(blockRule.MinAmount) || 0)) {
        return { blocked: true, message: blockRule.Notes };
      }
    }
    // No rule covers this amount. If this category HAS rules but none of
    // their ranges reach this high, that's a real ceiling — tell the
    // requester plainly instead of silently doing nothing (previously this
    // fell through to a generic "enter an amount" message with no
    // indication anything was wrong).
    if (candidates.length) {
      const highestMax = candidates.reduce((max, r) => {
        const m = (r.MaxAmount === '' || r.MaxAmount === null || r.MaxAmount === undefined) ? Infinity : Number(r.MaxAmount);
        return m > max ? m : max;
      }, -Infinity);
      if (highestMax !== Infinity && amt > highestMax) {
        return {
          blocked: true,
          message: `This amount (${formatAmount(amt)}) exceeds the maximum this app can route for "${category}" (up to ${formatAmount(highestMax)}). It needs EC/AGM-level approval outside this workflow — contact your Secretary or Treasurer.`
        };
      }
    }
    return { blocked: false, rule: null };
  }

  // Purchase Requisition's Procurement Method implies its own minimum
  // number of quotation documents (independent of whatever the DoFA
  // Matrix's MinimumDocs column separately requires) — e.g. "Three
  // Quotations" means 3 quotes need to be attached, not just 1 generic
  // "Rationale" file.
  function quotationCountFor(method) {
    return { 'One Quotation': 1, 'Two Quotations': 2, 'Three Quotations': 3 }[method] || 0;
  }

  function requiredDocsList(rule) {
    if (!rule || !rule.MinimumDocs) return [];
    return rule.MinimumDocs.split('+').map(s => s.trim()).filter(Boolean);
  }
  // ADDED Oct 2026 — see computeRequestState's comment on why EC approval
  // is no longer a live voting stage: a category still flagged
  // ECApprovalRequired ('Yes' or 'Ratification') on the DoFA Matrix now
  // requires the initiator to attach a scanned EC Approval Note at
  // submission instead (see ECApprovalNoteURL/renderSubmitForm's EC note
  // picker/doSubmitRequest's validation of it) — this is the single
  // source of truth both the submit form and the submit-time validation
  // check against, so they can never drift out of sync with each other.
  function requiresEcNote(rule) {
    return !!rule && (rule.ECApprovalRequired === 'Yes' || rule.ECApprovalRequired === 'Ratification');
  }
  // A written justification (e.g. "FM Justification", "Emergency
  // Justification Note") is content, not a document that needs scanning
  // and uploading — the requester can just type it in the Description
  // field. Only treated this way when it's the SOLE requirement; if it's
  // combined with something else (a quote, a comparative statement),
  // that other item still needs a real attachment.
  function isJustificationOnly(docs) {
    // Only a PURE justification/rationale requirement qualifies — "FM
    // Justification", "Emergency Justification Note", or "Rationale for
    // purchase" (R04, On Line Procurement) all write straight into
    // Description, no attachment needed. A doc like "Quote / Justification"
    // (R02) or "Min. Two Quotes or rationale in case of one quote" (R06)
    // mentions justification/rationale too, but pairs it with something
    // that genuinely needs attaching — bug found in testing: this used to
    // match on "justification" alone and silently skipped the required
    // quote attachment. "Rationale" was previously excluded outright
    // (to protect R06), which wrongly also blocked R04's pure "Rationale
    // for purchase" — R06 is still correctly excluded below on "quote"
    // alone, so excluding "rationale" specifically is no longer needed.
    return docs.length === 1 && /justification|rationale/i.test(docs[0]) &&
      !/quote|invoice|comparative|purchase request|receipt/i.test(docs[0]);
  }
  // Petty Cash Replenishment's requirement ("Original Documents Submitted
  // to Accountant") isn't a file to attach OR text to type — it's a
  // physical hand-off that already happened outside the app (the soft
  // copies are already on file from when each expense was logged). The
  // requester just confirms it via checkbox.
  function isDocsConfirmationOnly(docs) {
    return docs.length === 1 && /original documents submitted/i.test(docs[0]);
  }

  // ───────────────────────────────────────────────────────────
  // Petty Cash Float — live balance, never stored. Expense requests
  // deduct once Approved (no disbursement step — the FM already paid
  // from the float); Replenishment requests add back only once actually
  // paid out (DisbursementStage === 'Paid'), since that's when real cash
  // re-enters the float.
  // ───────────────────────────────────────────────────────────
  const PETTY_CASH_FLOAT_TARGET = 15000;
  const PETTY_CASH_OPERATIONAL_MIN = 2000;
  const PETTY_CASH_REPLENISHMENT_PAYMENT_TYPE = 'Petty Cash Replenishment';
  // The back-half settlement Payment Type for BOTH Petty Cash tiers
  // (≤₹1,000, submitted directly with no prior Spend Approval; >₹1,000,
  // linked via LinkedSpendRequestID to an existing Approval-to-Spend).
  // Added Sept 2026 per the Petty Cash redesign — previously any Petty
  // Cash Expense settled instantly on Spend Approval alone (see the old
  // isPettyCashExpense comment, kept below for history); now settlement
  // always happens off a Payment Request of this type, same pipeline as
  // every other payment (FM → Secretary → Treasurer → Accountant Expense
  // Sheet → Treasurer review again → settle), just skipping the
  // Disbursement Officer at the very end since no real bank payment
  // happens — see the isPettyCashSettlement branch in treasurerApprove.
  const PETTY_CASH_PAYMENT_TYPE = 'Petty Cash Payment';
  // ADDED Oct 2026 — duplicate-submission guard for New Payment Request.
  // isPaymentSubmitting (see submitPaymentRequest) only blocks a second
  // click within the SAME page load; it's an in-memory flag that resets
  // on reload and doesn't exist across a second tab/device. Nothing else
  // checked whether a near-identical Payment Request had just been filed,
  // which is how a genuine accidental double-submission (page reload,
  // "did that go through?", a flaky connection) silently created two full
  // duplicate FinanceRequests rows — see doSubmitPaymentRequest's
  // possibleDuplicate check. 10 minutes is deliberately short: long enough
  // to catch an accidental re-submit, short enough that a real second
  // payment to the same vendor for the same amount later the same day
  // isn't endlessly flagged.
  const DUPLICATE_SUBMIT_WINDOW_MS = 10 * 60 * 1000;
  // Matches a Replenishment either the OLD way (Category='Petty Cash',
  // PettyCashType='Replenishment' — pre-existing rows from before this
  // moved into Payment Requests) or the NEW way (a genuine Payment
  // Request with Category === the Payment Type string above). Both need
  // recognizing everywhere the float logic looks for one, so nothing
  // about already-submitted requests breaks.
  function isReplenishmentRequest(r) {
    return (r.Category === 'Petty Cash' && r.PettyCashType === 'Replenishment') ||
      (r.RequestType === 'PaymentRequest' && r.Category === PETTY_CASH_REPLENISHMENT_PAYMENT_TYPE);
  }
  // A genuine "Petty Cash Payment" Payment Request — the settlement
  // request that actually draws down the float (see computeFloatBalance).
  // There's no "old way" to recognize here (unlike Replenishment) — this
  // Payment Type is new.
  function isPettyCashPaymentRequest(r) {
    return r.RequestType === 'PaymentRequest' && r.Category === PETTY_CASH_PAYMENT_TYPE;
  }
  // Float only moves once real settlement happens: a "Petty Cash Payment"
  // Payment Request deducts, a Replenishment adds back, and BOTH only
  // count once actually paid out (DisbursementStage === 'Paid') — for a
  // Petty Cash Payment that "paid out" moment is the Treasurer's second
  // approval (of the Expense Sheet entry), which settles it straight to
  // 'Paid' by adjusting the float rather than routing to a Disbursement
  // Officer (see treasurerApprove's isPettyCashSettlement branch).
  function computeFloatBalance() {
    const expenseSum = requestsCache
      .filter(r => isPettyCashPaymentRequest(r) && r.Status === 'Approved' && r.DisbursementStage === 'Paid')
      .reduce((sum, r) => sum + (Number(r.Amount) || 0), 0);
    const replenishedSum = requestsCache
      .filter(r => isReplenishmentRequest(r) && r.Status === 'Approved' && r.DisbursementStage === 'Paid')
      .reduce((sum, r) => sum + (Number(r.Amount) || 0), 0);
    return PETTY_CASH_FLOAT_TARGET - expenseSum + replenishedSum;
  }
  // A Schedule A/B/C Spend-Approval row for Petty Cash's >₹1,000 tier
  // (Category='Petty Cash', PettyCashType='Expense') — this is ONLY the
  // pre-spend Approval-to-Spend step now (Secretary & Treasurer sign off
  // BEFORE the FM spends); it is Approved just like any other
  // Approval-to-Spend and then waits for the FM to submit a linked
  // "Petty Cash Payment" Payment Request (see isSupersededByPaymentRequest)
  // — it no longer settles by itself. (Kept the old name since it's
  // still widely used as a structural check — e.g. to keep it out of the
  // Accountant's direct "log Expense Sheet entry" queue, since a Petty
  // Cash entry always comes in via its linked Payment Request instead.)
  //
  // Before Sept 2026 this used to mean "fully settled the instant it's
  // Approved" — if any already-Approved-but-unlinked Petty Cash Expense
  // rows exist from before this change, submit a "Petty Cash Payment"
  // Payment Request (linked to each) to carry them through the new
  // settlement pipeline; computeFloatBalance no longer counts them until
  // that happens.
  function isPettyCashExpense(r) {
    return r.Category === 'Petty Cash' && r.PettyCashType === 'Expense';
  }
  // GENERALIZED Sept 2026, per explicit instruction: an Approval-to-Spend
  // amount is only ever an estimate/quotation at the time it's approved —
  // the real invoice/receipt only exists once the actual spend happens,
  // which can differ from the approved figure (e.g. approved ₹20,000,
  // actual invoice ₹19,950 or ₹20,100). So EVERY Standard request must
  // have a separate, linked Payment Request — carrying that real
  // invoice/receipt, going through its own FM→...→Treasurer approval
  // chain — before the Accountant can log an Expense Sheet entry from
  // it; the Accountant should never act on the Approval-to-Spend's own
  // estimated amount directly. The one exception is a category flagged
  // ProcuredByDisbursement (e.g. "On Line Procurement") — that already
  // has its own separate path where the Disbursement Officer buys first
  // and attaches the real invoice themselves, before the Accountant ever
  // sees it (see disbursementStageOnApproval) — it never goes through
  // "New Payment Request" at all, so requiring one here would strand it.
  // This is a direct generalization of isPettyCashExpense's own
  // already-built "waits for a linked Payment Request" mechanism (Petty
  // Cash naturally still matches this too, since it's never
  // ProcuredByDisbursement) — see isSupersededByPaymentRequest for what
  // happens once that linked Payment Request actually exists.
  function requiresLinkedPaymentRequest(r) {
    return r.RequestType !== 'PaymentRequest' && ruleForRequest(r).ProcuredByDisbursement !== 'Yes';
  }
  // A request is fully "done" — nothing further will ever happen to it —
  // once it's Rejected, or has actually been paid out (PaymentStatus/
  // DisbursementStage both get set to 'Paid' together, see releasePayment
  // and treasurerApprove's isPettyCashSettlement branch — checking either
  // is belt-and-braces). Used to keep "done" items out of the "N open"
  // tab-count badges (see countNewOpen) — being fully resolved is a
  // different thing from being "not new", and conflating the two made
  // completed/Paid requests read as if they still needed attention.
  function isRequestTerminal(r) {
    if (r.Status === 'Rejected') return true;
    if (r.Status !== 'Approved') return false;
    return r.DisbursementStage === 'Paid' || r.PaymentStatus === 'Paid';
  }
  // An Approval-to-Spend (RequestType !== 'PaymentRequest') that has since
  // had a Payment Request created against it (LinkedSpendRequestID) is
  // superseded for disbursement purposes — the real expense-sheet entry
  // happens off that Payment Request's own lifecycle (with its own,
  // possibly different, actual amount) once THAT completes its approval
  // chain, not off the original spend approval's estimated amount.
  // Without this, the ATS itself — already Status:'Approved' the moment
  // its own chain finished, same as any other request — would
  // independently show up in the Accountant's "Log Expense Entry" queue
  // too, pre-filled with the original approved-to-spend amount rather
  // than the real payment amount, and easy to log against by mistake
  // instead of the actual linked Payment Request.
  // REVISED Oct 2026 — a linked Payment Request that was Rejected (e.g.
  // by the Treasurer at payment review, see treasurerReject) or
  // Withdrawn no longer counts: it will never be paid, so the ATS goes
  // back to "approved — awaiting linked Payment Request" instead of
  // staying stuck showing "Payment in progress" for a dead request.
  function liveLinkedPayments(atsRequestId) {
    return requestsCache.filter(p => p.RequestType === 'PaymentRequest' && p.LinkedSpendRequestID === atsRequestId &&
      p.Status !== 'Rejected' && p.Status !== 'Cancelled');
  }
  function isSupersededByPaymentRequest(r) {
    return r.RequestType !== 'PaymentRequest' && liveLinkedPayments(r.RequestID).length > 0;
  }
  // Bug found in testing: nothing stopped a second Replenishment request
  // from being submitted while an earlier one was still in flight (not yet
  // Approved, or Approved but not yet actually Paid out) — so the float
  // could get "double-replenished" on paper, or simply confuse whoever's
  // tracking it, since the real cash top-up for the first request hadn't
  // arrived yet. Returns the existing in-flight Replenishment request, or
  // undefined if there isn't one.
  function inFlightReplenishment() {
    return requestsCache.find(r => isReplenishmentRequest(r) &&
      r.Status !== 'Rejected' && !(r.Status === 'Approved' && r.DisbursementStage === 'Paid'));
  }

  // ───────────────────────────────────────────────────────────
  // Petty Cash Ledger (Sept 2026) — a monthly, itemized Sr No/Date/
  // Description/Expenses/Replenishments/Balance view, built entirely from
  // the same settled transactions computeFloatBalance() already sums, so
  // this ledger's running balance always agrees with the float shown
  // everywhere else in the app. "Settled" means Status='Approved' AND
  // DisbursementStage='Paid' — a Petty Cash Payment reaches that the
  // moment the Treasurer's second approval adjusts the float (see
  // treasurerApprove's isPettyCashSettlement branch); a Replenishment
  // reaches it once the Disbursement Officer actually releases the cash.
  // ───────────────────────────────────────────────────────────
  function currentMonthStr() {
    const d = new Date();
    return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}`;
  }
  function pettyCashSettledRows() {
    return requestsCache.filter(r =>
      (isPettyCashPaymentRequest(r) || isReplenishmentRequest(r)) &&
      r.Status === 'Approved' && r.DisbursementStage === 'Paid' && r.PaymentDate);
  }
  // Every month that has at least one settled transaction, plus the
  // current calendar month always (so the ledger has somewhere to land
  // even before the very first Petty Cash Payment/Replenishment of a
  // fresh month has settled) — newest first, so the current/most recent
  // month is what the dropdown defaults to.
  function pettyCashAvailableMonths() {
    const months = new Set(pettyCashSettledRows().map(r => r.PaymentDate.slice(0, 7)));
    months.add(currentMonthStr());
    return [...months].sort().reverse();
  }
  let pettyCashSelectedMonth = null; // 'YYYY-MM' — sticky across re-renders of this tab, reset to current month on first open

  // ───────────────────────────────────────────────────────────
  // Approver matching — parses strings like "Secretary & President"
  // (AND — both required) or "Secretary / Operations Head" (OR — either
  // one suffices) from the matrix, and checks a Roles-sheet user against
  // them by Title (President/Secretary/Treasurer) or Role (TRES/FM/EC).
  // ───────────────────────────────────────────────────────────
  function parseApproverGroups(spec) {
    if (!spec || spec === '—' || spec === '-') return [];
    const andParts = spec.split(/\s*&\s*|\s+and\s+/i).map(s => s.trim()).filter(Boolean);
    return andParts.map(part => part.split('/').map(s => s.trim()).filter(Boolean));
  }

  function roleMatchesToken(person, token) {
    const t = token.toLowerCase();
    const role = (person.Role || '').toLowerCase();
    const title = (person.Title || '').toLowerCase();
    if (t === 'treasurer') return role === 'tres' || title.indexOf('treasurer') !== -1;
    // ADDED 27-Aug-2026: 'secretary'/'president' only ever matched via a
    // Title column that has never existed in the live Roles sheet, so
    // these two stages could never auto-skip self-approval. Now also
    // match the SECY/PRES role codes the user added to Shweta's and
    // Varsha's rows, mirroring the existing role-code fallback pattern
    // already used for 'treasurer' (tres) and 'operations head' (ops).
    if (t === 'secretary') return role === 'secy' || title.indexOf('secretary') !== -1;
    if (t === 'president') return role === 'pres' || title.indexOf('president') !== -1;
    if (t === 'operations head') return title.indexOf('operations head') !== -1 || role.indexOf('ops') !== -1;
    if (t === 'fm') return role === 'fm';
    return title.indexOf(t) !== -1 || role === t;
  }

  function personMatchesAndGroup(person, orGroup) {
    return orGroup.some(tok => roleMatchesToken(person, tok));
  }

  function isEcMember(person) {
    const v = String(person.EC_Member || '').toLowerCase();
    return v === 'true' || v === 'yes' || v === '1';
  }
  function isAdmin(person) {
    return String(person.AdminAccess || '').toLowerCase() === 'true' || (person.Role || '').toUpperCase() === 'DEV';
  }

  // ─── "View As" (read-only) ────────────────────────────────────
  // Lets an admin browse the Finance Application exactly as another
  // named person would see it — My Requests, Sent Back, My Approvals,
  // Approval Queue — without needing that person's own login. Built to
  // diagnose "why isn't X showing up for so-and-so" (those four views
  // are all filtered by literal identity, not role, so an admin's own
  // login never sees someone else's items there). Deliberately
  // read-only: render() forces currentSectionCanEdit false for as long
  // as this is active, which already gates every write action across
  // the whole module (submit, approve/reject, resubmit, log an Expense
  // Sheet entry, release payment, set/revise a budget, add a contract —
  // see the Finance Permissions Matrix "Read Only" feature this reuses),
  // and every renderNotesThread() call site is switched to
  // canWrite:!isViewingAs() so a note can't be posted under someone
  // else's name either. Holds the FULL rolesCache row of the
  // impersonated person (Name/Role/Title/etc.), or null when nobody is
  // being impersonated.
  let viewAsPerson = null;
  function isViewingAs() { return !!viewAsPerson; }
  // The identity to filter "my stuff" views by — the impersonated
  // person while View As is active, otherwise whoever is actually
  // logged in. NEVER use this for anything that writes to the sheet;
  // writes must always be attributed to the real MVOA.getUser(), and
  // are disabled outright while impersonating (see above).
  function effectiveUser() {
    if (!viewAsPerson) return MVOA.getUser();
    // Field names are lowercase here (name/role/title) to match the
    // shape MVOA.getUser() itself returns — shared.js's own login/roles
    // cache uses lowercase keys, whereas this module's OWN rolesCache
    // (viewAsPerson, built via rowToObj against the finance COLS arrays)
    // uses capitalized ones (Name/Role/Title). Includes title so
    // MVOA.canViewFinanceSection/canEditFinanceSection's displayTitle()
    // lookup uses the impersonated person's actual Title (e.g.
    // "Secretary") against the Permissions Matrix, not just a generic
    // role-code label.
    return { name: viewAsPerson.Name, role: viewAsPerson.Role || '', title: viewAsPerson.Title || '' };
  }

  // ───────────────────────────────────────────────────────────
  // Stage engine — given a request + its approvals log, works out
  // what stage is next, who may act on it, and whether the whole
  // request is now fully approved or rejected.
  // ───────────────────────────────────────────────────────────
  // Bug found in testing: this didn't accept/pass a `force` param, unlike
  // loadAll() (fixed earlier this session for the exact same reason) — a
  // read immediately after appending a fresh Approval row (right below,
  // in decide()) could return a stale cached snapshot missing that very
  // row, so computeRequestState() would wrongly think the stage wasn't
  // done yet and Status never flipped to Approved even though the
  // approval genuinely went through. This is why two Petty Cash
  // Replenishments stayed stuck at PendingApproval despite their trail
  // correctly showing both stages Approved — a later, unrelated read (My
  // Requests, minutes afterward) no longer hit the stale window and
  // showed the truth, which is what made this look like a display bug
  // rather than a data one.
  async function loadApprovalsFor(requestId, force) {
    const rows = await MVOA.sheetsRead(TAB_APPROVALS, force);
    return rows.slice(1).map((r, i) => rowToObj(APPROVAL_COLS, r, i + 2))
      .filter(a => a.RequestID === requestId);
  }

  // Bug found in testing: every one of this file's three ApprovalID
  // generation sites (FM auto-approval on Payment Request submit,
  // decide(), resubmitRequest()) was calling MVOA.nextId('APR', [])
  // with a hardcoded EMPTY array instead of the sheet's real existing
  // IDs — meaning every single approval-log row ever written, across
  // every request and every stage, got assigned the exact same
  // ApprovalID. Harmless to read paths (nothing looks anything up by
  // ApprovalID), but a real data-integrity defect in FinanceApprovals
  // worth fixing outright. Centralized here so all three call the same
  // correct logic.
  async function nextApprovalId() {
    const rows = await MVOA.sheetsRead(TAB_APPROVALS, true);
    const existingIds = rows.slice(1).map(r => r[0]).filter(Boolean);
    return MVOA.nextId('APR', existingIds);
  }

  // ───────────────────────────────────────────────────────────
  // Generic stage-chain walker — replays every approval EVENT
  // (Approved / Rejected / SentBack) in chronological order against an
  // ordered list of stage definitions, so "Send Back" can move the
  // pointer backward by exactly one required stage (or to the
  // Initiator, before the first stage) — and if that stage later
  // approves again, walk forward again from there. This is what makes
  // cascading send-backs "one level at a time, however many times"
  // work correctly without a separate stored position field: position
  // is always fully re-derivable from the approvals log, same
  // philosophy as everything else in this module.
  // stageDefs: ordered array of { key, isDone(approvalsAtThisVisit) }.
  // Returns { position, rejected, fullyApproved, sentBackAt,
  // approvalsAtPosition } — position is a stage key, the literal
  // string 'Initiator', or null (only meaningful when
  // rejected/fullyApproved). sentBackAt is the most recent SentBack
  // event (kept for display even after later events at the SAME
  // position). approvalsAtPosition is whatever's accumulated at the
  // CURRENT stage since last arriving there (e.g. for EC quorum count).
  // ───────────────────────────────────────────────────────────
  function walkStageChain(stageDefs, approvals) {
    if (!stageDefs.length) return { position: null, rejected: false, fullyApproved: true, sentBackAt: null, approvalsAtPosition: [] };
    const sorted = approvals.slice().sort((a, b) => (a.Timestamp || '').localeCompare(b.Timestamp || ''));
    let idx = 0; // index into stageDefs; -1 = with Initiator; stageDefs.length = fully approved
    let rejected = false;
    let approvalsSinceEntry = [];
    let sentBackAt = null;
    for (const a of sorted) {
      if (rejected || idx >= stageDefs.length) continue;
      if (idx < 0) {
        // With the Initiator — only a Resubmitted event moves this forward again.
        if (a.Stage === 'Initiator' && a.Decision === 'Resubmitted') { idx = 0; approvalsSinceEntry = []; }
        continue;
      }
      const def = stageDefs[idx];
      if (a.Stage !== def.key) continue;
      if (a.Decision === 'Rejected') { rejected = true; continue; }
      if (a.Decision === 'SentBack') { sentBackAt = a; idx -= 1; approvalsSinceEntry = []; continue; }
      if (a.Decision === 'Approved') {
        approvalsSinceEntry.push(a);
        if (def.isDone(approvalsSinceEntry)) { idx += 1; approvalsSinceEntry = []; }
      }
    }
    if (rejected) return { position: null, rejected: true, fullyApproved: false, sentBackAt, approvalsAtPosition: [] };
    if (idx >= stageDefs.length) return { position: null, rejected: false, fullyApproved: true, sentBackAt, approvalsAtPosition: [] };
    if (idx < 0) return { position: 'Initiator', rejected: false, fullyApproved: false, sentBackAt, approvalsAtPosition: [] };
    return { position: stageDefs[idx].key, rejected: false, fullyApproved: false, sentBackAt, approvalsAtPosition: approvalsSinceEntry };
  }
  function approvalMatchesGroup(a, orGroup) {
    const person = rolesCache.find(p => p.Name === a.ApproverName) || { Role: a.ApproverRole, Title: a.ApproverRole };
    return personMatchesAndGroup(person, orGroup);
  }
  // Same lookup-with-fallback pattern as approvalMatchesGroup, for
  // membership checks (EC quorum) rather than role/title token matching.
  function personForApproval(a) {
    return rolesCache.find(p => p.Name === a.ApproverName) || { Role: a.ApproverRole, Title: a.ApproverRole, EC_Member: '' };
  }

  // REWRITTEN 27-Aug-2026 per explicit user instruction: "if those who
  // approve are already EC members then their approval should count in
  // quorum." Previously EC quorum only counted approvals cast SPECIFICALLY
  // while the request was already sitting at the EC stage — an EC
  // member's earlier Administrative or Financial approval (which happens
  // chronologically BEFORE the request ever reaches EC) didn't count at
  // all, so the same person effectively had to approve twice: once for
  // their real stage, once again for EC. Now ANY 'Approved' decision at
  // Administrative, Financial, OR EC, cast by someone who IS a CURRENT EC
  // member (checked live against rolesCache, same as everywhere else —
  // if their EC_Member flag changes later, this recomputes accordingly,
  // consistent with this module's "always re-derive from the log, never
  // snapshot" philosophy), counts as one of the distinct votes toward
  // quorum. This can't be expressed with the generic walkStageChain used
  // for every other chain in this file (Payment Request, Budget Revision)
  // — that walker only ever recognizes a stage's OWN Stage-tagged events,
  // and by the time the pointer reaches EC, earlier Administrative/
  // Financial events have already been consumed and are invisible to it.
  // So this keeps its own combined replay instead of delegating, but
  // preserves the exact same SentBack-cascades-one-level-at-a-time and
  // Reject-ends-it-immediately semantics walkStageChain has everywhere
  // else. walkStageChain itself is untouched — Payment Request and Budget
  // Revision chains still use it exactly as before.
  function ecQualifyingApproverCount(approvalsSoFar) {
    return new Set(
      approvalsSoFar
        .filter(a => a.Decision === 'Approved' && ['Administrative', 'Financial', 'EC'].includes(a.Stage))
        .filter(a => isEcMember(personForApproval(a)))
        .map(a => a.ApproverName)
    ).size;
  }
  function walkAtsStageChain(adminGroups, finGroups, ecRequired, agmRequired, quorum, approvals) {
    const stageKeys = [];
    if (adminGroups.length) stageKeys.push('Administrative');
    if (finGroups.length) stageKeys.push('Financial');
    if (ecRequired) stageKeys.push('EC');
    if (agmRequired) stageKeys.push('AGM');
    if (!stageKeys.length) return { position: null, rejected: false, fullyApproved: true, sentBackAt: null, ecCount: 0 };

    const sorted = approvals.slice().sort((a, b) => (a.Timestamp || '').localeCompare(b.Timestamp || ''));
    let idx = 0;
    let rejected = false;
    let approvalsSinceEntry = [];
    let sentBackAt = null;
    const approvalsSoFar = [];

    function isDoneAt(i, visit) {
      const key = stageKeys[i];
      if (key === 'Administrative') return adminGroups.every(g => visit.some(a => approvalMatchesGroup(a, g)));
      if (key === 'Financial') return finGroups.every(g => visit.some(a => approvalMatchesGroup(a, g)));
      if (key === 'EC') return ecQualifyingApproverCount(approvalsSoFar) >= quorum;
      if (key === 'AGM') return visit.length > 0;
      return false;
    }
    // Re-checked after EVERY processed event (not only ones matching the
    // current stage) — because EC's completion depends on the FULL
    // history so far, not just events tagged 'EC', a stage can already be
    // satisfied purely by carry-over the moment we arrive, with no
    // dedicated same-stage event required to trigger it. Harmless no-op
    // for Administrative/Financial/AGM, whose isDone only ever looks at
    // `visit` (the same as before this change).
    function tryAutoAdvance() {
      while (idx >= 0 && idx < stageKeys.length && isDoneAt(idx, approvalsSinceEntry)) {
        idx += 1; approvalsSinceEntry = [];
      }
    }
    tryAutoAdvance();

    for (const a of sorted) {
      if (rejected || idx >= stageKeys.length) continue;
      approvalsSoFar.push(a);
      if (idx < 0) {
        if (a.Stage === 'Initiator' && a.Decision === 'Resubmitted') { idx = 0; approvalsSinceEntry = []; tryAutoAdvance(); }
        continue;
      }
      const key = stageKeys[idx];
      if (a.Stage !== key) { tryAutoAdvance(); continue; }
      if (a.Decision === 'Rejected') { rejected = true; continue; }
      if (a.Decision === 'SentBack') { sentBackAt = a; idx -= 1; approvalsSinceEntry = []; tryAutoAdvance(); continue; }
      if (a.Decision === 'Approved') { approvalsSinceEntry.push(a); tryAutoAdvance(); }
    }

    const ecCount = ecQualifyingApproverCount(approvalsSoFar);
    if (rejected) return { position: null, rejected: true, fullyApproved: false, sentBackAt, ecCount };
    if (idx >= stageKeys.length) return { position: null, rejected: false, fullyApproved: true, sentBackAt, ecCount };
    if (idx < 0) return { position: 'Initiator', rejected: false, fullyApproved: false, sentBackAt, ecCount };
    return { position: stageKeys[idx], rejected: false, fullyApproved: false, sentBackAt, ecCount };
  }

  // Computes the current status of a request from its rule + approvals log.
  // Returns { stage, groups, ecCount, quorum, rejected, fullyApproved, sentBackAt }
  // stage may be 'Administrative' | 'Financial' | 'EC' | 'AGM' | 'Initiator' | null
  function computeRequestState(request, approvals) {
    const rule = rulesCache.find(r => r.RuleID === request.RuleID) || {};
    const adminGroups = parseApproverGroups(rule.AdministrativeApprover);
    const finGroups = parseApproverGroups(rule.FinancialApprover);
    const agmRequired = rule.AGMApprovalRequired === 'Yes';
    const quorum = Number(request.QuorumRequired) || Number(rule.QuorumOverride) || DEFAULT_QUORUM;

    // REVISED Oct 2026 per explicit instruction: "wherever EC approval is
    // needed, the workflow does not need to move to each EC member to
    // fulfill the quorum... the initiator will attach the EC approval
    // note... It will then follow the path of admin approval and
    // financial approval with the attached note. So we will not need the
    // min 6 approvals on the workflow." EC approval is now satisfied at
    // SUBMISSION time by the initiator attaching the EC Approval Note
    // (see requiresEcNote/ECApprovalNoteURL and doSubmitRequest's
    // validation of it) rather than by a live quorum-of-N voting stage —
    // so 'EC' is never pushed onto the live chain here, hardcoded false
    // regardless of rule.ECApprovalRequired. ecQualifyingApproverCount/
    // ecCount/quorum are left in place and still computed below purely so
    // an already-in-flight request that logged real EC-stage approvals
    // before this change shipped still shows that history correctly; per
    // this module's "always re-derive from the log, never snapshot"
    // philosophy (see ecQualifyingApproverCount's own comment), such a
    // request is also retroactively treated as past its EC gate the
    // moment this ships, same as Administrative/Financial.
    const result = walkAtsStageChain(adminGroups, finGroups, false, agmRequired, quorum, approvals);
    return {
      stage: result.position, groups: result.position === 'Administrative' ? adminGroups : result.position === 'Financial' ? finGroups : undefined,
      rejected: result.rejected, fullyApproved: result.fullyApproved,
      ecCount: result.position === 'EC' ? result.ecCount : 0, quorum, sentBackAt: result.sentBackAt
    };
  }

  // ───────────────────────────────────────────────────────────
  // Schedule D — Payment Request stage engine. Separate from
  // computeRequestState() above on purpose (see PAYMENT_RULE_COLS
  // comment) — walks a FIXED FM→OpsHead→Secretary→President→Treasurer
  // chain, skipping any stage this PaymentType doesn't require. No
  // amount tiers, no EC/AGM — Schedule D doesn't use either.
  // ───────────────────────────────────────────────────────────
  const PAYMENT_STAGE_ROLE_TOKEN = { FM: 'fm', OpsHead: 'operations head', Secretary: 'secretary', Treasurer: 'treasurer', President: 'president' };
  const PAYMENT_STAGE_REQUIRED_COL = { FM: 'FMRequired', OpsHead: 'OpsHeadRequired', Secretary: 'SecretaryRequired', Treasurer: 'TreasurerRequired', President: 'PresidentRequired' };
  const PAYMENT_STAGE_LABEL = { FM: 'FM Verification', OpsHead: 'Operations Head — Technical Acceptance', Secretary: 'Secretary — Admin Approval', Treasurer: 'Treasurer — Financial Approval', President: 'President Approval' };
  // REVISED 27-Aug-2026, per explicit user instruction: the workflow now
  // has TWO distinct Treasurer touchpoints, not one. After admin approval
  // (Secretary and/or President, whichever this PaymentType requires),
  // the request now goes to the Treasurer for approval HERE — a genuine
  // Approval Queue stage, same as FM/OpsHead/Secretary/President — before
  // the Accountant ever sees it. Only once that's approved does Status
  // become 'Approved' and the Accountant's "needs an Expense Sheet entry"
  // queue picks it up. The Accountant logs the entry → Treasurer reviews
  // and passes THAT expense sheet entry (the existing, separate
  // disbursement-pipeline touchpoint — see treasurerApprove()) → only
  // then does it move to the Disbursement Officer. So: admin approval →
  // Treasurer → Accountant → Treasurer → Disbursement Officer, exactly as
  // requested. (This reverses an earlier fix — see git history — that had
  // deliberately excluded Treasurer from this pre-approval walk to avoid
  // a double-approval; the user has now confirmed two touchpoints are
  // actually what's wanted.) 'Treasurer' is placed LAST in the order below
  // so it always follows Secretary/President rather than sitting between
  // them.
  const PAYMENT_PRE_APPROVAL_STAGES = ['FM', 'OpsHead', 'Secretary', 'President', 'Treasurer'];
  function paymentRuleFor(paymentType) {
    return paymentRulesCache.find(r => r.PaymentType === paymentType) || {};
  }
  // WCC (FIN-F-002) threshold — per Governance Note 5: mandatory for
  // Repairs & Maintenance / CAPEX works above ₹50,000 per expense, but
  // does NOT apply to procurement of GOODS (as opposed to works/
  // services) where delivery was verified via FIN-F-005 Goods Receipt /
  // Material Receipt instead. This needs its own logic rather than a
  // static MinimumDocs string, since the actual requirement depends on
  // amount AND on whether this is a goods purchase — both only known
  // once the person is filling out the form, not from the rule alone.
  const WCC_THRESHOLD = 50000;
  const WCC_PAYMENT_TYPES = ['Repairs & Maintenance Payments', 'Capital Expenditure (CAPEX) Payments'];
  function isWccPaymentType(paymentType) {
    return WCC_PAYMENT_TYPES.includes(paymentType);
  }
  function effectiveDocsForPayment(paymentType, amount, isGoodsProcurement) {
    if (!isWccPaymentType(paymentType)) return requiredDocsList(paymentRuleFor(paymentType));
    if (isGoodsProcurement) return ['FIN-F-005 Goods Receipt / Material Receipt', 'Vendor Invoice'];
    if ((Number(amount) || 0) > WCC_THRESHOLD) return ['WCC (FIN-F-002)', 'Vendor Invoice'];
    return ['Vendor Invoice'];
  }
  function computePaymentRequestState(request, approvals) {
    const rule = paymentRuleFor(request.Category);
    // 'Treasurer' is included in this pre-approval walk (as of 27-Aug-2026
    // — see PAYMENT_PRE_APPROVAL_STAGES comment above) as a genuine stage
    // this request must clear before Status becomes 'Approved', separate
    // from the Treasurer's later expense-sheet review in the disbursement
    // pipeline.
    const order = PAYMENT_PRE_APPROVAL_STAGES;
    const stageDefs = order.filter(k => rule[PAYMENT_STAGE_REQUIRED_COL[k]] === 'Yes')
      .map(k => ({ key: k, isDone: (visit) => visit.length > 0 }));
    const result = walkStageChain(stageDefs, approvals);
    return { stage: result.position, rejected: result.rejected, fullyApproved: result.fullyApproved, sentBackAt: result.sentBackAt };
  }

  // ───────────────────────────────────────────────────────────
  // Budget Revision stage engine — Secretary AND President AND Treasurer
  // must all individually approve (fixed order, none skippable) before
  // the Treasurer can apply the proposed value. Uses the same
  // walkStageChain() as every other approval chain here, so Reject /
  // re-propose behaves consistently with the rest of the app.
  // ───────────────────────────────────────────────────────────
  const BUDGET_REVISION_STAGE_ORDER = ['Secretary', 'President', 'Treasurer'];
  const BUDGET_REVISION_STAGE_ROLE_TOKEN = { Secretary: 'secretary', President: 'president', Treasurer: 'treasurer' };
  function computeBudgetRevisionState(revision, approvals) {
    const stageDefs = BUDGET_REVISION_STAGE_ORDER.map(k => ({ key: k, isDone: (visit) => visit.length > 0 }));
    const result = walkStageChain(stageDefs, approvals);
    return { stage: result.position, rejected: result.rejected, fullyApproved: result.fullyApproved };
  }
  // A Payment Request with NO required stages at all (shouldn't normally
  // happen — every real Schedule D row needs at least Treasurer — but
  // guards the same way the Schedule A/B/C zero-approver case does)
  function paymentHasNoApprovalStages(paymentType) {
    const rule = paymentRuleFor(paymentType);
    // TreasurerRequired is now included in this check (27-Aug-2026) — see
    // PAYMENT_PRE_APPROVAL_STAGES.
    return PAYMENT_PRE_APPROVAL_STAGES.map(k => PAYMENT_STAGE_REQUIRED_COL[k])
      .every(col => rule[col] !== 'Yes');
  }

  function isEligibleForRequest(user, request) {
    // Cheap check used only for the Home-tile badge count — full per-stage
    // eligibility is recomputed properly inside renderQueue().
    return true;
  }

  // ───────────────────────────────────────────────────────────
  // Human-readable "where is this right now" — covers BOTH chains
  // (spend-approval via computeRequestState, and payment-release via
  // DisbursementStage) so the requester always has one clear answer,
  // whichever half of the pipeline the request is currently in.
  // ───────────────────────────────────────────────────────────
  // "Since when" — appended to every ongoing (non-final) stage badge so a
  // requester can see how long something's been sitting, not just where.
  // Uses StageEnteredAt (the moment it entered its CURRENT stage, not
  // when it was first submitted) since that's what actually answers
  // "how long has whoever's turn it is had this."
  function sinceText(request) {
    return request.StageEnteredAt ? ` — since ${formatDate(request.StageEnteredAt)}` : '';
  }

  // ADDED Sept 2026 — wraps the existing logic below (renamed to
  // stageDescriptionInner) so a Disabled ATS keeps showing its real,
  // unchanged status (Paid / awaiting Expense Sheet entry / whatever it
  // already was) with a "🔒 Closed · " prefix, per "The disabled ATS
  // should remain visible everywhere it appears today, just marked
  // closed" — never hidden, never a replacement message.
  function stageDescription(request, approvals) {
    const result = stageDescriptionInner(request, approvals);
    if (isAtsDisabled(request)) return { text: `🔒 Closed · ${result.text}`, cls: result.cls };
    return result;
  }
  function stageDescriptionInner(request, approvals) {
    // ADDED Oct 2026 — must be checked before everything below it, same
    // as Rejected: Status 'Cancelled' is a brand-new terminal state (see
    // cancelRequest) that isn't PendingApproval, isn't Rejected, and
    // would otherwise fall straight into the Approved/DisbursementStage
    // switch at the bottom of this function and show something actively
    // wrong, like "awaiting Expense Sheet entry," for a request that was
    // withdrawn.
    if (request.Status === 'Cancelled') return { text: `🚫 Withdrawn by requester${sinceText(request)}`, cls: 'rejected' };
    if (request.Status === 'Rejected') return { text: 'Rejected', cls: 'rejected' };
    if (request.Status === 'PendingApproval') {
      if (request.RequestType === 'PaymentRequest') {
        const state = computePaymentRequestState(request, approvals);
        if (state.stage === 'Initiator') return { text: `🔁 Sent back to you${state.sentBackAt && state.sentBackAt.Comment ? ' — "' + escapeHtml(state.sentBackAt.Comment) + '"' : ''}${sinceText(request)}`, cls: 'rejected' };
        const label = { FM: 'FM Verification', OpsHead: 'Operations Head approval', Secretary: 'Secretary approval', Treasurer: 'Treasurer approval', President: 'President approval' };
        return { text: (state.stage ? `Awaiting ${label[state.stage]}` : 'Pending approval') + sinceText(request), cls: 'pending' };
      }
      const rule = rulesCache.find(r => r.RuleID === request.RuleID) || {};
      const state = computeRequestState(request, approvals);
      if (state.stage === 'Initiator') return { text: `🔁 Sent back to you${state.sentBackAt && state.sentBackAt.Comment ? ' — "' + escapeHtml(state.sentBackAt.Comment) + '"' : ''}${sinceText(request)}`, cls: 'rejected' };
      if (state.stage === 'Administrative') return { text: `Awaiting ${rule.AdministrativeApprover || 'Administrative'} approval${sinceText(request)}`, cls: 'pending' };
      if (state.stage === 'Financial') return { text: `Awaiting ${rule.FinancialApprover || 'Financial'} approval${sinceText(request)}`, cls: 'pending' };
      if (state.stage === 'EC') return { text: `Awaiting EC approval (${state.ecCount} of ${state.quorum})${sinceText(request)}`, cls: 'pending' };
      if (state.stage === 'AGM') return { text: `Awaiting AGM approval${sinceText(request)}`, cls: 'pending' };
      return { text: `Pending approval${sinceText(request)}`, cls: 'pending' };
    }
    // An Approval-to-Spend that's been superseded by a linked Payment
    // Request (see isSupersededByPaymentRequest) never gets its OWN
    // DisbursementStage set — the actual expense-sheet entry and payout
    // happen off the Payment Request instead. Without this, the ATS's own
    // badge would sit at "awaiting Expense Sheet entry" forever, even
    // after the linked payment was fully disbursed — bug found in
    // testing (the ATS's detail view showed a stale "awaiting" badge
    // while its own Payment Release checklist correctly stayed all-
    // pending, since neither had actually moved for THIS record).
    if (isSupersededByPaymentRequest(request)) {
      const linked = liveLinkedPayments(request.RequestID);
      const paid = linked.find(p => p.DisbursementStage === 'Paid');
      if (paid) return { text: `Paid via linked Payment Request ${paid.RequestID}${paid.PaymentRef ? ' (Ref: ' + paid.PaymentRef + ')' : ''}`, cls: 'paid' };
      const active = linked[0];
      // Bug found in testing: a linked Payment Request that hasn't even
      // finished ITS OWN pre-approval chain yet (Status still
      // 'PendingApproval' — FM/OpsHead/Secretary/President/Treasurer, per
      // PAYMENT_PRE_APPROVAL_STAGES) was still shown here as "Payment in
      // progress", which reads as active disbursement processing that
      // hasn't actually started (and may never — the Payment Request
      // could still be sent back or rejected). Only call it "in progress"
      // once that Payment Request is itself Approved.
      if (active.Status !== 'Approved') {
        return { text: `Linked Payment Request ${active.RequestID} submitted — awaiting its own approvals`, cls: 'pending' };
      }
      return { text: `Payment in progress — see linked Payment Request ${active.RequestID}`, cls: 'approved' };
    }
    // A Petty Cash Expense Approval-to-Spend (>₹1,000 tier) that's
    // Approved but has no Payment Request linked yet — never enters the
    // Accountant's direct queue (see isPettyCashExpense), so without this
    // it would otherwise fall into the generic "awaiting Expense Sheet
    // entry" default below, which isn't true until the FM actually
    // submits the linked Payment Request.
    if (isPettyCashExpense(request)) {
      return { text: `Approved — awaiting linked "${PETTY_CASH_PAYMENT_TYPE}" Payment Request (FM)${sinceText(request)}`, cls: 'approved' };
    }
    // GENERALIZED Sept 2026 — every other Approval-to-Spend not already
    // routed through the Disbursement Officer (ProcuredByDisbursement)
    // has the exact same "not enough on its own" situation as Petty Cash
    // above: it's Approved, but nobody's submitted the linked Payment
    // Request (with the real invoice) yet, so it isn't actually sitting
    // with the Accountant to act on — see requiresLinkedPaymentRequest.
    if (requiresLinkedPaymentRequest(request)) {
      return { text: `Approved — awaiting linked Payment Request${sinceText(request)}`, cls: 'approved' };
    }
    // Status === 'Approved' — now in the Schedule D payment-release chain
    switch (request.DisbursementStage) {
      case 'PendingProcurement': return { text: `Approved — awaiting purchase (Disbursement Officer)${sinceText(request)}`, cls: 'approved' };
      case 'PendingTreasurer': return { text: `Awaiting Treasurer review (payment release)${sinceText(request)}`, cls: 'approved' };
      case 'NeedsCorrection': return { text: `Sent back by Treasurer for correction — waiting on Accountant${sinceText(request)}`, cls: 'rejected' };
      case 'PendingPayment': return { text: `Treasurer approved — awaiting Disbursement Officer${sinceText(request)}`, cls: 'approved' };
      case 'Paid': return { text: 'Paid' + (request.PaymentRef ? ` (Ref: ${request.PaymentRef})` : ''), cls: 'paid' };
      default: return { text: `Approved — awaiting Expense Sheet entry (Accountant)${sinceText(request)}`, cls: 'approved' };
    }
  }
  function stageBadgeHtml(request, approvals) {
    const s = stageDescription(request, approvals);
    return statusBadge(s.text, s.cls);
  }

  // "🆕 New" indicator — compares each request's StageEnteredAt against
  // when THIS browser last opened the given tab (stored in localStorage).
  // Superseded by the shared StageOpenedAt mechanism below, which the
  // person explicitly asked for (New/Open state visible to everyone,
  // not per-browser) — kept only as unused history in case a per-browser
  // signal is ever wanted again for something else.

  // ───────────────────────────────────────────────────────────
  // New → Open tracking. Shared across everyone with access (stored on
  // the request row itself, not per-browser) — an item is "New" until
  // someone individually opens it, at which point it becomes "Open" for
  // everyone, permanently, until the request moves to its next stage
  // (which resets StageOpenedAt to blank again — see every StageEnteredAt
  // write site). Deliberately NOT triggered just by a tab rendering, since
  // that would mark everything "seen" in bulk the instant the tab opens —
  // the whole point is granular, one-at-a-time acknowledgement.
  // ───────────────────────────────────────────────────────────
  function isItemNew(request) {
    return !request.StageOpenedAt;
  }
  function countNewOpen(list) {
    return { open: list.filter(r => !isItemNew(r)).length, newCount: list.filter(isItemNew).length };
  }
  async function markStageOpened(requestId, container) {
    const req = requestsCache.find(r => r.RequestID === requestId);
    if (!req || req.StageOpenedAt) return; // already opened, or not found — no-op
    const now = new Date().toISOString();
    req.StageOpenedAt = now; // optimistic local update so the UI responds instantly
    try {
      await MVOA.sheetsUpdateRow(TAB_REQUESTS, req.rowNumber, objToRow(REQUEST_COLS, req));
    } catch (e) {
      // Best-effort — if this write fails the item will just show as New
      // again on next full refresh, which is a safe direction to fail in.
    }
  }
  // Same shared-state philosophy as StageOpenedAt, kept as its own field
  // (see REQUEST_COLS comment) — the Notes thread's "new" flag. Marked
  // opened once anyone actually views the thread; reset to unread every
  // time a new note is appended (see the Add Note handler below).
  async function markNotesOpened(requestId) {
    const req = requestsCache.find(r => r.RequestID === requestId);
    if (!req || req.NotesOpenedAt) return;
    const now = new Date().toISOString();
    req.NotesOpenedAt = now;
    try {
      await MVOA.sheetsUpdateRow(TAB_REQUESTS, req.rowNumber, objToRow(REQUEST_COLS, req));
    } catch (e) { /* best-effort, same as markStageOpened */ }
  }
  async function markNotesUnread(requestId) {
    const req = requestsCache.find(r => r.RequestID === requestId);
    if (!req) return;
    req.NotesOpenedAt = '';
    try {
      await MVOA.sheetsUpdateRow(TAB_REQUESTS, req.rowNumber, objToRow(REQUEST_COLS, req));
    } catch (e) { /* best-effort */ }
  }
  // Shared across every card that shows a Notes button (My Requests,
  // Approval Queue, My Approvals) so the "new note" flag looks and
  // behaves identically everywhere.
  function hasUnreadNote(request, noteCount) {
    return noteCount > 0 && !request.NotesOpenedAt;
  }
  function notesButtonHtml(request, noteCount, btnClass, dataAttrs) {
    const flagged = hasUnreadNote(request, noteCount);
    return `<button class="${btnClass} btn-secondary" ${dataAttrs} style="font-size:0.8rem;padding:4px 10px;${flagged ? 'border-color:#b3261e;color:#b3261e;font-weight:600;' : ''}">${flagged ? '🆕' : '💬'} Notes${noteCount ? ` (${noteCount})` : ''}</button>`;
  }
  // ADDED Sept 2026 — "Disable this ATS", per explicit instruction:
  // reversible, restricted to Secretary/Treasurer/President/Admin, and
  // only ever offered on a fully-Approved Schedule A/B/C request (never a
  // PaymentRequest — those don't get an ATS-style close). Deliberately
  // checks the REAL logged-in person via currentPerson() (which reads
  // MVOA.getUser() directly) rather than effectiveUser(), and is NOT
  // ANDed with currentSectionCanEdit the way every other write action
  // is — both on purpose, per "Developer should also get this as a View
  // as": View As is only ever reachable by an Admin/DEV in the first
  // place (see the header's admin-only dropdown), so an Admin/DEV keeps
  // this control even while impersonating someone else to browse, while
  // every other write action on the page stays correctly locked out
  // (those all gate on currentSectionCanEdit, which View As forces
  // false). A real Secretary/Treasurer/President who ISN'T viewing as
  // anyone gets it directly, same as asked.
  function canDisableAts(request) {
    if (request.RequestType === 'PaymentRequest' || request.Status !== 'Approved') return false;
    const person = currentPerson();
    return isSecretaryPerson(person) || isTreasurerPerson(person) || isPresidentPerson(person) || isAdmin(person);
  }
  function disableAtsButtonHtml(request) {
    if (!canDisableAts(request)) return '';
    const disabled = isAtsDisabled(request);
    return `<button class="fin-disable-ats-toggle btn-secondary" data-request-id="${escapeHtml(request.RequestID)}" style="font-size:0.8rem;padding:4px 10px;${disabled ? 'border-color:#8a6d00;color:#8a6d00;font-weight:600;' : ''}">${disabled ? '🔓 Enable this ATS' : '🔒 Disable this ATS'}</button>`;
  }
  // Shared handler wired up wherever disableAtsButtonHtml's button
  // appears (My Requests, My Approvals) — see those render functions.
  async function toggleDisableAts(requestId, container) {
    const r = requestsCache.find(x => x.RequestID === requestId);
    if (!r) return;
    const wasDisabled = isAtsDisabled(r);
    const msg = wasDisabled
      ? `Re-enable "${r.Category} — ${formatAmount(r.Amount)}"? It becomes selectable again in the "Linked Spend Approval" picker on a new Payment Request, and its budget reservation resumes protecting whichever is higher — its own amount or its linked payments so far.`
      : `Disable "${r.Category} — ${formatAmount(r.Amount)}"? It will show 🔒 Closed everywhere it appears, drop out of the "Linked Spend Approval" picker on new Payment Requests, and its budget consumption will switch to the actual total of its linked, Approved Payment Requests. This is reversible — you can Enable it again later.`;
    if (!confirm(msg)) return;
    const prevValue = r.Disabled;
    r.Disabled = wasDisabled ? '' : 'TRUE';
    try {
      await MVOA.sheetsUpdateRow(TAB_REQUESTS, r.rowNumber, objToRow(REQUEST_COLS, r));
      await MVOA.logAudit({ module: 'Finance', requestId: r.RequestID, eventType: wasDisabled ? 'ATS Re-enabled' : 'ATS Disabled', comment: '', statusAfter: r.Status });
    } catch (e) {
      r.Disabled = prevValue;
      alert(`Could not update: ${e.message}`);
      return;
    }
    render(container);
  }

  // ───────────────────────────────────────────────────────────
  // WITHDRAW (Cancel) — ADDED Oct 2026, per explicit request: "sometimes
  // a wrong ATS or ATP gets submitted which the initiator realizes later.
  // Need provision for cancelling of ATS or ATP by initiator. In this
  // case, if subsequently levels have approved it, there should be a
  // message to them indicating that this particular ATS or ATP has been
  // withdrawn." Sets a brand-new terminal Status value, 'Cancelled' —
  // every stage-engine/badge/queue-filter site that branches on Status
  // was checked and either already handles it for free (computeQueueCards/
  // updateBadge's Status==='PendingApproval' filters, renderRequestTrailHtml's
  // decision-icon lookup) or has an explicit new branch added for it
  // (decide(), stageDescriptionInner, displayStatusInner,
  // cancellationDetailHtml wired into My Approvals/My Requests — see
  // those functions' own comments).
  //
  // REVISED Oct 2026 per explicit follow-up, after the first version
  // blocked Withdraw on an Approved ATS the moment ANY Payment Request
  // was linked to it at all: "If a particular ATP against an ATS has
  // been approved and payment initiated, the ATS cannot be cancelled by
  // initiator — it should only be possible to disable ATS. Withdrawing
  // of ATS should be possible by initiator as long as payment is not
  // made for an ATP associated with that ATS." So the real line is
  // whether money has actually moved (DisbursementStage reaches 'Paid'
  // — see markPaid), not whether a payment merely exists or is even
  // fully approved. "If an ATS is cancelled and its ATP is already
  // initiated, then the ATP would also need to be withdrawn" — cancelRequest
  // below cascades the withdrawal to every still-unpaid linked Payment
  // Request automatically, which is exactly what makes allowing Withdraw
  // here (instead of just blocking it) safe: by the time this function
  // returns true, cancelRequest is able to pull every loose end with it in
  // the same action. Once even ONE linked payment has been Paid, Withdraw
  // is no longer offered for the ATS at all — Disable/Enable (see
  // disableAtsButtonHtml) is the only retirement path left from there.
  // For an ATP (Payment Request) itself, eligible any time before IT is
  // actually Paid.
  // ───────────────────────────────────────────────────────────
  function linkedPaymentsFor(atsRequestId) {
    return requestsCache.filter(p => p.RequestType === 'PaymentRequest' && p.LinkedSpendRequestID === atsRequestId);
  }
  function canCancelRequest(request, user) {
    if (!request || !user || request.RequestedBy !== user.name) return false;
    if (request.Status === 'PendingApproval') return true;
    if (request.Status !== 'Approved') return false;
    if (request.RequestType === 'PaymentRequest') return request.DisbursementStage !== 'Paid';
    if (isAtsDisabled(request)) return false;
    const hasPaidLinkedPayment = linkedPaymentsFor(request.RequestID).some(p => p.DisbursementStage === 'Paid');
    return !hasPaidLinkedPayment;
  }
  // Still-open linked payments a Withdraw of this ATS would cascade to —
  // used both to size the heads-up in the Withdraw prompt and by
  // cancelRequest itself, so the two never drift out of sync.
  function cascadeCancelTargets(atsRequestId) {
    return linkedPaymentsFor(atsRequestId).filter(p => p.Status !== 'Cancelled' && p.Status !== 'Rejected' && p.DisbursementStage !== 'Paid');
  }
  function cancelButtonHtml(request) {
    // Write action attributed to the real logged-in identity — hidden
    // outright while View As is active rather than offered against the
    // impersonated person's name (same rule as every other write action
    // in this module — see effectiveUser's own comment).
    if (isViewingAs() || !canCancelRequest(request, MVOA.getUser())) return '';
    return `<button class="fin-cancel-request-btn btn-secondary" data-request-id="${escapeHtml(request.RequestID)}" style="font-size:0.8rem;padding:4px 10px;color:#b3261e;border-color:#b3261e;">🚫 Withdraw</button>`;
  }
  // The actual sheet write for a single request's withdrawal — split out
  // of cancelRequest so the same logic can run once for the request the
  // user clicked Withdraw on, and again for each linked payment it
  // cascades to, without duplicating the FinanceApprovals/FinanceRequests
  // write pair.
  async function writeCancellation(req, reason) {
    const user = MVOA.getUser();
    const approvals = await loadApprovalsFor(req.RequestID, true);
    const state = computeAnyRequestState(req, approvals);
    const approvalId = await nextApprovalId();
    const row = {
      ApprovalID: approvalId, RequestID: req.RequestID, ApproverName: user.name, ApproverRole: user.role || '',
      Stage: state.stage || req.Status, Decision: 'Cancelled', Comment: reason || '', Timestamp: new Date().toISOString()
    };
    await MVOA.sheetsAppend(TAB_APPROVALS, objToRow(APPROVAL_COLS, row));
    const now = new Date().toISOString();
    const updated = Object.assign({}, req, { Status: 'Cancelled', ClosedDate: now, ClosedBy: user.name, StageEnteredAt: now, StageOpenedAt: '' });
    await MVOA.sheetsUpdateRow(TAB_REQUESTS, req.rowNumber, objToRow(REQUEST_COLS, updated));
    await MVOA.logAudit({ module: 'Finance', requestId: req.RequestID, eventType: 'Withdrawn by requester', comment: reason || '', statusAfter: 'Cancelled' });
  }
  // Shared handler wired up wherever cancelButtonHtml's button appears
  // (currently My Requests only) — mirrors toggleDisableAts's shape:
  // write the sheet, log it (here as a genuine FinanceApprovals row
  // rather than via the Notes table — see the "Add Note" NoteID bug
  // noted elsewhere in this file, deliberately not reused for this),
  // refresh, re-render. For an ATS, cascades to every still-unpaid linked
  // Payment Request (see cascadeCancelTargets/canCancelRequest's comment)
  // — each one gets its own FinanceApprovals 'Cancelled' row explaining
  // it was pulled automatically because its linked ATS was withdrawn, so
  // the same "visible to the previous level" surfacing (cancellationDetailHtml)
  // picks it up on the payment's own approvers' My Approvals cards too.
  async function cancelRequest(requestId, reason, container) {
    const req = requestsCache.find(r => r.RequestID === requestId);
    if (!req) return;
    try {
      await writeCancellation(req, reason);
      if (req.RequestType !== 'PaymentRequest') {
        const cascadeTargets = cascadeCancelTargets(req.RequestID);
        for (const p of cascadeTargets) {
          const cascadeReason = `Withdrawn automatically — its linked Approval to Spend (${req.RequestID}) was withdrawn by ${MVOA.getUser().name}${reason ? `: "${reason}"` : '.'}`;
          await writeCancellation(p, cascadeReason);
        }
      }
    } catch (e) {
      alert(`Could not withdraw: ${e.message}`);
      return;
    }
    await loadAll(true);
    render(container);
  }

  // ───────────────────────────────────────────────────────────
  // ATTACHMENT REPLACE — ADDED Oct 2026, per explicit request: "in both
  // cases, ATS and ATP, sometimes the user attaches the wrong document
  // and there is no provision of edit the uploaded document or photo.
  // Need to add this provision." A dedicated 1:1 slot picker rather than
  // reusing renderDocAttachmentPicker verbatim — that one only ever fills
  // an EMPTY slot (see resubmitRequest's own comment on that exact
  // limitation); this one's whole point is overwriting a FILLED slot.
  //
  // Eligibility is intentionally a bit more permissive than
  // canCancelRequest just above: an ATS still blocks Withdraw once a
  // linked payment has actually been Paid (see that function), but
  // swapping out a wrong photo/document on the ATS itself doesn't touch
  // that payment's own trail at all, so this never needs that check.
  // ───────────────────────────────────────────────────────────
  function canEditOwnRequest(request, user) {
    if (!request || !user || request.RequestedBy !== user.name) return false;
    if (request.Status === 'PendingApproval') return true;
    if (request.Status !== 'Approved') return false;
    if (request.RequestType === 'PaymentRequest') return request.DisbursementStage !== 'Paid';
    return !isAtsDisabled(request);
  }
  function manageAttachmentsButtonHtml(request) {
    if (isViewingAs() || !canEditOwnRequest(request, MVOA.getUser())) return '';
    return `<button class="fin-manage-attachments-toggle btn-secondary" data-request-id="${escapeHtml(request.RequestID)}" style="font-size:0.8rem;padding:4px 10px;">📎 Manage Attachments</button>`;
  }
  // Fills (or refills) the hidden body div under the Manage Attachments
  // toggle with one row per fixed AttachmentURL slot — current link (if
  // any) plus Camera/File pick buttons, mirroring the Camera/File pair
  // renderDocAttachmentPicker already uses for named documents.
  //
  // REVISED Oct 2026 per explicit follow-up ("please add edit/replace
  // option for EC note too"): extends the exact same row/picker/replace
  // mechanism to ECApprovalNoteURL — shown only for an ATS whose rule
  // actually requires one (see requiresEcNote); an ATP has no EC concept
  // at all, and most ATS categories don't need this slot. replaceAttachment
  // itself needed no change to support this — it already overwrites
  // whatever field name it's given.
  async function renderAttachmentManager(bodyEl, request, container) {
    const slots = ['AttachmentURL_1', 'AttachmentURL_2', 'AttachmentURL_3', 'AttachmentURL_4']
      .map((slot, i) => ({ slot, label: `Attachment ${i + 1}` }));
    if (request.RequestType !== 'PaymentRequest') {
      const rule = rulesCache.find(r => r.RuleID === request.RuleID) || {};
      if (requiresEcNote(rule)) slots.push({ slot: 'ECApprovalNoteURL', label: 'EC Approval Note' });
    }
    bodyEl.innerHTML = `
      <div style="margin:8px 0 0;padding:10px;background:var(--card-bg);border:1px solid var(--border);border-radius:var(--radius);">
        ${slots.map(({ slot, label }) => {
          const url = request[slot];
          const verb = url ? 'Replace' : 'Add';
          return `
          <div class="mvoa-row" style="gap:6px;flex-wrap:wrap;align-items:center;margin-bottom:6px;">
            <span style="flex:1;min-width:140px;">${url ? `<a href="${url}" target="_blank" rel="noopener">📎 ${escapeHtml(label)}</a>` : `<span class="muted">${escapeHtml(label)}: none</span>`}</span>
            <button class="btn-secondary fin-att-replace-pick" data-slot="${slot}" data-label="${escapeHtml(label)}" data-mode="camera" style="padding:6px 10px;margin:0;">📷 ${verb} (Camera)</button>
            <button class="btn-secondary fin-att-replace-pick" data-slot="${slot}" data-label="${escapeHtml(label)}" data-mode="file" style="padding:6px 10px;margin:0;">📄 ${verb} (File)</button>
          </div>
          <p class="error-text fin-att-replace-error" data-slot="${slot}" style="min-height:1em;margin:0 0 6px;"></p>`;
        }).join('')}
      </div>`;
    bodyEl.querySelectorAll('.fin-att-replace-pick').forEach(btn => {
      btn.addEventListener('click', async () => {
        const slot = btn.dataset.slot;
        const label = btn.dataset.label || slot;
        const errEl = bodyEl.querySelector(`.fin-att-replace-error[data-slot="${slot}"]`);
        errEl.textContent = '';
        let picked;
        try {
          picked = await MVOA.pickAttachment({ photoOnly: btn.dataset.mode === 'camera', useCamera: btn.dataset.mode === 'camera' });
        } catch (e) {
          errEl.textContent = 'Could not open picker: ' + e.message;
          return;
        }
        if (!picked) return; // user cancelled the file/camera dialog
        setBtnBusy(btn, 'Uploading…');
        try {
          await replaceAttachment(request.RequestID, slot, picked, container, label);
        } catch (e) {
          errEl.textContent = 'Could not save attachment: ' + e.message;
          clearBtnBusy(btn, `${btn.dataset.mode === 'camera' ? '📷' : '📄'} ${request[slot] ? 'Replace' : 'Add'} (${btn.dataset.mode === 'camera' ? 'Camera' : 'File'})`);
        }
      });
    });
  }
  // Overwrites exactly one attachment-URL field — the counterpart to
  // resubmitRequest's attachment handling, which only ever fills an
  // EMPTY slot and never touches a filled one. Works for any such field
  // by name (AttachmentURL_1-3 or ECApprovalNoteURL — see
  // renderAttachmentManager), so this itself needed no change to pick up
  // the EC note. `label` is cosmetic only, for the audit log entry.
  // Best-effort delete of the OLD file: deletePhotoFromDrive throws if
  // the Apps Script's delete action isn't deployed (see that function's
  // own comment) — that must never block the replacement itself, so it's
  // wrapped separately and the sheet's URL is swapped either way.
  async function replaceAttachment(requestId, slot, picked, container, label) {
    const req = requestsCache.find(r => r.RequestID === requestId);
    if (!req) return;
    const oldUrl = req[slot];
    const newUrl = await MVOA.uploadPhotoToDrive(picked.file, `${requestId}_${slot}_replace_${picked.name}`);
    const updated = Object.assign({}, req, { [slot]: newUrl });
    await MVOA.sheetsUpdateRow(TAB_REQUESTS, req.rowNumber, objToRow(REQUEST_COLS, updated));
    await MVOA.logAudit({ module: 'Finance', requestId, eventType: `${label || slot} replaced`, comment: '', statusAfter: req.Status });
    if (oldUrl) {
      try { await MVOA.deletePhotoFromDrive(oldUrl); } catch (e) { /* best-effort — see comment above */ }
    }
    await loadAll(true);
    render(container);
  }

  // A condensed, click-to-open card for a New item — shows just enough to
  // identify it plus the 🆕 badge; clicking it marks it Opened (shared,
  // permanent) and re-renders the tab so it now shows in full with its
  // real action buttons, and the nav-bar counts shift by one.
  function newItemCardHtml(req, summaryLine) {
    return `
      <div class="mvoa-list-item fin-new-item-card" data-request-id="${escapeHtml(req.RequestID)}" style="cursor:pointer;">
        <div class="mvoa-row">
          <strong>${escapeHtml(req.Category)} — ${formatAmount(req.Amount)}</strong>
          <span class="mvoa-badge" style="color:#8a4b00;background:#fff1de;">🆕 New — tap to open</span>
        </div>
        <p class="muted" style="margin:4px 0;font-size:0.8rem;">Initiated by ${escapeHtml(req.RequestedBy || '—')} · ${formatDate(req.RequestedDate)}</p>
        ${summaryLine || ''}
      </div>`;
  }
  function wireNewItemCards(scopeEl, onOpened) {
    scopeEl.querySelectorAll('.fin-new-item-card').forEach(el => {
      el.addEventListener('click', async () => {
        await markStageOpened(el.dataset.requestId);
        onOpened();
      });
    });
  }

  // ───────────────────────────────────────────────────────────
  // DASHBOARD — 5th top-level tab, gated through the Finance Permissions
  // Matrix exactly like Spend Approval/Payment Approval/Budget/Contracts
  // (see FINANCE_TOP_TAB_SECTION.dashboard). Purely a read-only landing
  // view built from data loadAll() already has in memory — no new sheet
  // reads, no write actions, so currentSectionCanEdit doesn't apply here.
  // v1 is deliberately plain CSS (progress bars, stat tiles, ranked
  // lists) — nothing else in this app pulls in a charting library, and
  // this keeps the dashboard dependency-free and working offline like the
  // rest of the PWA. A monthly trend chart, vendor ranking, and TDS/
  // contract-expiry flags are a planned follow-up round, not in this
  // version.
  // ───────────────────────────────────────────────────────────
  // ADDED Sept 2026 — `key`/`active` make a tile a click-to-expand
  // drill-down (see dashboardStatDrilldownKey/dashboardStatDrilldownPanelHtml
  // below), same idea as the existing Pipeline badges. Omit `key` (as no
  // current call site does, but kept optional for safety) to render the
  // original plain, non-clickable tile.
  function dashboardStatTileHtml(label, value, sublabel, color, key, active) {
    // flex:1 1 0 (basis explicitly ZERO, not a content-derived or fixed
    // pixel basis) — every tile then grows purely by its flex-grow ratio,
    // which is identical across all six, so they end up exactly equal
    // width regardless of how much text is inside any one of them.
    // CSS Grid with auto-fit was tried here instead and made things worse:
    // when the surrounding container's width is itself indefinite (being
    // computed by shrink-to-fit from its own content, which is the case
    // here), `repeat(auto-fit, ...)` resolves to a single column per the
    // spec — collapsing the whole row to one narrow stacked column, which
    // is exactly the regression seen in testing. Flexbox with an explicit
    // zero basis doesn't have that failure mode.
    return `
      <div class="${key ? 'fin-dashboard-stat-tile' : ''}" ${key ? `data-key="${escapeHtml(key)}"` : ''} style="flex:1 1 0;min-width:150px;box-sizing:border-box;background:#fff;border:1px solid ${active ? '#185fa5' : '#e0e0e0'};border-radius:8px;padding:12px 14px;${key ? 'cursor:pointer;' : ''}">
        <div class="mvoa-row" style="align-items:flex-start;">
          <div class="muted" style="font-size:0.78rem;">${escapeHtml(label)}</div>
          ${key ? `<span class="muted" style="font-size:0.7rem;line-height:1;">${active ? '▲' : '▼'}</span>` : ''}
        </div>
        <div style="font-size:1.35rem;font-weight:700;${color ? `color:${color};` : ''}margin-top:2px;">${value}</div>
        ${sublabel ? `<div class="muted" style="font-size:0.75rem;margin-top:2px;">${sublabel}</div>` : ''}
      </div>`;
  }
  function dashboardBarHtml(consumed, total) {
    const pct = total > 0 ? (consumed / total) * 100 : (consumed > 0 ? 100 : 0);
    const shownPct = Math.max(0, Math.min(100, pct));
    const over = consumed > total;
    const color = over || pct >= 90 ? '#b3261e' : pct >= 70 ? '#8a6d00' : '#1e6b33';
    return `<div style="background:#eee;border-radius:6px;overflow:hidden;height:9px;width:100%;"><div style="background:${color};height:100%;width:${shownPct}%;"></div></div>`;
  }

  // Which pipeline badge (if any) is currently expanded into the inline
  // drill-down list below the badge row — a module-level "view state"
  // variable in the same style as contractsSubView/currentTopTab, so it
  // survives the re-render each click triggers but resets when the module
  // remounts. null = nothing expanded.
  let dashboardDrilldownKey = null;
  // ADDED Sept 2026 — independent click-to-expand state for the top stat
  // tile row and for the Budget Utilization category rows, kept separate
  // from dashboardDrilldownKey (the Pipeline badges above) so opening one
  // section's breakdown doesn't close another's — each section expands
  // in place, right below itself. null = nothing expanded for that
  // section.
  let dashboardStatDrilldownKey = null;
  let dashboardBudgetDrilldownCategory = null;
  // Lazily-loaded "Pending With" text for the 'pendingApprovals' stat
  // tile's drill-down — same reasoning as dashboardDrilldownStageMap
  // below: knowing exactly which approver a request is waiting on needs
  // FinanceApprovals, which the dashboard otherwise avoids fetching, so
  // it's only pulled in once that specific tile is actually opened.
  // Keyed by RequestID, same shape as dashboardDrilldownStageMap. null
  // while loading/not yet fetched.
  let dashboardStatDrilldownStageMap = null;
  // Only the two "Pending Approval" groups can be sitting at more than one
  // possible stage (Administrative/Financial/EC/AGM for spend, FM/OpsHead/
  // Secretary/Treasurer/President for payment) — everything else in the
  // pipeline (Needs Expense Entry, Needs Correction, Pending Treasurer
  // Review, Pending Disbursement) already IS a single specific stage, so
  // the badge label itself already answers "where". For those two, the
  // exact stage needs FinanceApprovals (who's approved so far) which the
  // dashboard otherwise deliberately avoids fetching — so it's loaded
  // lazily, only when one of these two badges is actually opened, into
  // this map ({ [RequestID]: 'Awaiting ___ approval — since ...' }).
  const APPROVAL_STAGE_GROUP_KEYS = ['pendingApprovalSpend', 'pendingApprovalPayment'];
  let dashboardDrilldownStageMap = null;
  function dashboardBadgeHtml(key, label, count, bg, fg) {
    const active = dashboardDrilldownKey === key;
    return `<button type="button" class="mvoa-badge fin-dashboard-badge" data-key="${escapeHtml(key)}" style="background:${bg};color:${fg};border:${active ? `2px solid ${fg}` : 'none'};cursor:pointer;font:inherit;">${escapeHtml(label)} — ${count}</button>`;
  }
  function dashboardDrilldownPanelHtml(group, key) {
    const isApprovalStageGroup = APPROVAL_STAGE_GROUP_KEYS.includes(key);
    return `
      <div class="card" style="background:#f7f9fb;margin-bottom:14px;">
        <div class="mvoa-row" style="margin-bottom:8px;">
          <strong style="font-size:0.85rem;">${escapeHtml(group.label)} — ${group.rows.length}</strong>
          <button type="button" id="fin-dashboard-drilldown-close" class="btn-secondary" style="font-size:0.75rem;padding:2px 10px;">✕ Close</button>
        </div>
        ${group.rows.length ? `
          <div style="overflow-x:auto;width:100%;">
          <table class="mvoa-table" style="width:100%;">
            <thead><tr><th>Request ID</th><th>Category</th><th>Amount</th><th>Requested By</th><th>${isApprovalStageGroup ? 'Pending With' : 'Status'}</th></tr></thead>
            <tbody>
              ${group.rows.map(r => {
                let statusCell;
                if (isApprovalStageGroup) {
                  statusCell = dashboardDrilldownStageMap ? (dashboardDrilldownStageMap[r.RequestID] || displayStatus(r)) : '<span class="muted">Loading…</span>';
                } else {
                  statusCell = displayStatus(r);
                }
                return `
                <tr>
                  <td>${escapeHtml(r.RequestID)}</td>
                  <td>${escapeHtml(r.Category)}${r.Vendor ? ` <span class="muted">(${escapeHtml(r.Vendor)})</span>` : ''}</td>
                  <td>${formatAmount(r.Amount)}</td>
                  <td>${escapeHtml(r.RequestedBy)}</td>
                  <td>${statusCell}</td>
                </tr>`;
              }).join('')}
            </tbody>
          </table>
          </div>` : `<p class="muted">Nothing currently in this state.</p>`}
      </div>`;
  }

  // Small shared close-button header, same look as dashboardDrilldownPanelHtml
  // above — used by both new drill-down panels below.
  function dashboardPanelHeaderHtml(title, closeId) {
    return `
      <div class="mvoa-row" style="margin-bottom:8px;">
        <strong style="font-size:0.85rem;">${title}</strong>
        <button type="button" id="${closeId}" class="btn-secondary fin-dashboard-panel-close" style="font-size:0.75rem;padding:2px 10px;">✕ Close</button>
      </div>`;
  }
  // ADDED Sept 2026 — optional `withCol` ({label, resolve(r)}) inserts a
  // "Pending With" column between Requested By and the date column.
  // resolve() may return either plain text (escaped by the caller if
  // needed) or an already-safe HTML string — same convention as
  // dashboardDrilldownPanelHtml's stage-map cell above, which this
  // mirrors, so a "Loading…" placeholder or a stageDescription() string
  // (already includes its own "— since ..." suffix) can both be passed
  // straight through unescaped.
  function dashboardRequestsTableHtml(rows, dateCol, withCol) {
    if (!rows.length) return `<p class="muted">Nothing here.</p>`;
    return `
      <div style="overflow-x:auto;width:100%;">
      <table class="mvoa-table" style="width:100%;">
        <thead><tr><th>Request ID</th><th>Category</th><th>Amount</th><th>Requested By</th>${withCol ? `<th>${escapeHtml(withCol.label)}</th>` : ''}<th>${escapeHtml(dateCol.label)}</th></tr></thead>
        <tbody>
          ${rows.map(r => `
            <tr>
              <td>${escapeHtml(r.RequestID)}</td>
              <td>${escapeHtml(r.Category)}${r.Vendor ? ` <span class="muted">(${escapeHtml(r.Vendor)})</span>` : ''}</td>
              <td>${formatAmount(r.Amount)}</td>
              <td>${escapeHtml(r.RequestedBy)}</td>
              ${withCol ? `<td>${withCol.resolve(r)}</td>` : ''}
              <td>${formatDate(r[dateCol.field])}</td>
            </tr>`).join('')}
        </tbody>
      </table>
      </div>`;
  }
  // ADDED Sept 2026 — click-to-expand breakdowns for the top stat tile
  // row (dashboardStatTileHtml's `key`/`active`). Read-only: every panel
  // here is just a table/summary over data already loaded for the
  // dashboard, nothing editable and nothing that triggers a write. `ctx`
  // carries the values renderDashboardTab already computed for the tiles
  // themselves, so a figure shown here can never drift from the tile
  // above it.
  function dashboardStatDrilldownPanelHtml(key, ctx) {
    const closeId = 'fin-dashboard-stat-drilldown-close';
    if (key === 'fyBudget') {
      return `
        <div class="card" style="background:#f7f9fb;margin-top:10px;margin-bottom:16px;">
          ${dashboardPanelHeaderHtml(`Budget lines — FY ${escapeHtml(ctx.fy)}`, closeId)}
          ${ctx.budgetRowsFy.length ? `
            <div style="overflow-x:auto;width:100%;">
            <table class="mvoa-table" style="width:100%;">
              <thead><tr><th>Category</th><th>Total Budget</th><th>Notes</th></tr></thead>
              <tbody>
                ${ctx.budgetRowsFy.map(b => `
                  <tr>
                    <td>${escapeHtml(b.Category)}</td>
                    <td>${formatAmount(b.TotalBudget)}</td>
                    <td class="muted">${escapeHtml(b.Notes || '—')}</td>
                  </tr>`).join('')}
              </tbody>
            </table>
            </div>` : `<p class="muted">No budget lines set up yet for this FY — see the 📊 Budget tab.</p>`}
        </div>`;
    }
    if (key === 'spent' || key === 'remaining') {
      // Both tiles are facets of the same per-category numbers — same
      // breakdown table for either, since "what's remaining" and "what's
      // been spent" are two columns of the exact same Category x FY data
      // already drawn (as bars) in the Budget Utilization card below.
      // The individual requests behind any one category's Consumed
      // figure are one click away on that category's own row instead of
      // repeated here.
      return `
        <div class="card" style="background:#f7f9fb;margin-top:10px;margin-bottom:16px;">
          ${dashboardPanelHeaderHtml(`Category breakdown — FY ${escapeHtml(ctx.fy)}`, closeId)}
          ${ctx.budgetRowsFy.length ? `
            <div style="overflow-x:auto;width:100%;">
            <table class="mvoa-table" style="width:100%;">
              <thead><tr><th>Category</th><th>Total</th><th>Consumed</th><th>Remaining</th><th>%</th></tr></thead>
              <tbody>
                ${ctx.budgetRowsFy.map(b => {
                  const info = budgetInfoFor(b.Category, ctx.fy);
                  const pct = info.total > 0 ? Math.round((info.consumed / info.total) * 100) : 0;
                  return `
                    <tr>
                      <td>${escapeHtml(b.Category)}</td>
                      <td>${formatAmount(info.total)}</td>
                      <td>${formatAmount(info.consumed)}</td>
                      <td style="${info.available < 0 ? 'color:#b3261e;' : ''}">${formatAmount(info.available)}</td>
                      <td>${pct}%</td>
                    </tr>`;
                }).join('')}
              </tbody>
            </table>
            </div>
            <p class="muted" style="font-size:0.75rem;margin:8px 0 0;">Tap a category in Budget Utilization below to see the individual requests behind its Consumed figure.</p>`
            : `<p class="muted">No budget lines set up yet for this FY — see the 📊 Budget tab.</p>`}
        </div>`;
    }
    if (key === 'pendingApprovals') {
      // "Pending With" needs FinanceApprovals (who's approved so far),
      // fetched lazily by the click handler into ctx.pendingApprovalsStageMap
      // — same lazy-load reasoning as the Pipeline badges' own stage map.
      // stageDescription()'s text already carries its own "— since ..."
      // suffix (see sinceText), so this one column covers both "with
      // whom" and "since when" at once; Submitted stays alongside it for
      // when the request first came in, which can be well before it
      // reached its current stage.
      const stageMap = ctx.pendingApprovalsStageMap;
      return `
        <div class="card" style="background:#f7f9fb;margin-top:10px;margin-bottom:16px;">
          ${dashboardPanelHeaderHtml(`Pending Approvals — ${ctx.pendingApprovalAll.length}`, closeId)}
          ${dashboardRequestsTableHtml(ctx.pendingApprovalAll, { label: 'Submitted', field: 'RequestedDate' }, {
            label: 'Pending With',
            resolve: r => stageMap ? (stageMap[r.RequestID] || displayStatus(r)) : '<span class="muted">Loading…</span>'
          })}
        </div>`;
    }
    if (key === 'awaitingDisbursement') {
      // Every row here sits at the exact same stage (DisbursementStage
      // 'PendingPayment') — no per-row lookup needed, "Pending With" is
      // always the Disbursement Officer. "Since" (StageEnteredAt) already
      // says when it got there.
      return `
        <div class="card" style="background:#f7f9fb;margin-top:10px;margin-bottom:16px;">
          ${dashboardPanelHeaderHtml(`Awaiting Disbursement — ${ctx.pendingPaymentRows.length}`, closeId)}
          ${dashboardRequestsTableHtml(ctx.pendingPaymentRows, { label: 'Since', field: 'StageEnteredAt' }, {
            label: 'Pending With', resolve: () => 'Disbursement Officer'
          })}
        </div>`;
    }
    if (key === 'paidThisMonth') {
      return `
        <div class="card" style="background:#f7f9fb;margin-top:10px;margin-bottom:16px;">
          ${dashboardPanelHeaderHtml(`Paid This Month — ${ctx.paidThisMonthRows.length}`, closeId)}
          ${dashboardRequestsTableHtml(ctx.paidThisMonthRows, { label: 'Paid', field: 'PaymentDate' })}
        </div>`;
    }
    if (key === 'pettyCashSpendThisMonth' && ctx.pcUsingRegister) {
      return `
        <div class="card" style="background:#f7f9fb;margin-top:10px;margin-bottom:16px;">
          ${dashboardPanelHeaderHtml(`Petty Cash Spend This Month — ${ctx.pcSpendRows.length}`, closeId)}
          ${ctx.pcSpendRows.length ? `
            <div style="overflow-x:auto;width:100%;">
            <table class="mvoa-table" style="width:100%;">
              <thead><tr><th>Date</th><th>Party</th><th>Incurred by</th><th>Nature</th><th>Amount</th></tr></thead>
              <tbody>${ctx.pcSpendRows.map(e => `<tr><td>${escapeHtml(formatDateOnly(e.EntryDate))}</td><td>${escapeHtml(e.PartyName || '')}</td><td>${escapeHtml(e.IncurredBy || '')}</td><td>${escapeHtml(e.Nature || '')}</td><td>${formatAmount(pcAmt(e))}</td></tr>`).join('')}</tbody>
            </table></div>` : `<p class="muted">No petty cash expenses recorded this month.</p>`}
        </div>`;
    }
    if (key === 'pettyCashBalance' && ctx.pcUsingRegister) {
      const m = ctx.pcCurMonth || { opening: 0, cashIn: 0, expense: 0, closing: 0 };
      return `
        <div class="card" style="background:#f7f9fb;margin-top:10px;margin-bottom:16px;">
          ${dashboardPanelHeaderHtml('Petty Cash Balance — how it’s made up (this month)', closeId)}
          <p style="margin:4px 0;font-size:0.85rem;">Opening ${formatAmount(m.opening)} + Cash in ${formatAmount(m.cashIn)} − Expenses ${formatAmount(m.expense)} = <strong>${formatAmount(m.closing)}</strong></p>
        </div>`;
    }
    if (key === 'pettyCashSpendThisMonth') {
      return `
        <div class="card" style="background:#f7f9fb;margin-top:10px;margin-bottom:16px;">
          ${dashboardPanelHeaderHtml(`Petty Cash Spend This Month — ${ctx.pettyCashSpendThisMonthRows.length}`, closeId)}
          ${dashboardRequestsTableHtml(ctx.pettyCashSpendThisMonthRows, { label: 'Paid', field: 'PaymentDate' })}
        </div>`;
    }
    if (key === 'pettyCashBalance') {
      const expenseRows = requestsCache.filter(r => isPettyCashPaymentRequest(r) && r.Status === 'Approved' && r.DisbursementStage === 'Paid');
      const replenishRows = requestsCache.filter(r => isReplenishmentRequest(r) && r.Status === 'Approved' && r.DisbursementStage === 'Paid');
      const expenseSum = expenseRows.reduce((s, r) => s + (Number(r.Amount) || 0), 0);
      const replenishSum = replenishRows.reduce((s, r) => s + (Number(r.Amount) || 0), 0);
      const combined = expenseRows.map(r => Object.assign({}, r, { _sign: '−', _kind: 'Petty Cash Payment' }))
        .concat(replenishRows.map(r => Object.assign({}, r, { _sign: '+', _kind: 'Replenishment' })))
        .sort((a, b) => (b.PaymentDate || '').localeCompare(a.PaymentDate || ''));
      return `
        <div class="card" style="background:#f7f9fb;margin-top:10px;margin-bottom:16px;">
          ${dashboardPanelHeaderHtml('Petty Cash Balance — how it’s made up', closeId)}
          <p style="margin:4px 0;font-size:0.85rem;">Target float ${formatAmount(PETTY_CASH_FLOAT_TARGET)} − Paid Expenses ${formatAmount(expenseSum)} + Paid Replenishments ${formatAmount(replenishSum)} = <strong>${formatAmount(PETTY_CASH_FLOAT_TARGET - expenseSum + replenishSum)}</strong></p>
          ${combined.length ? `
            <div style="overflow-x:auto;width:100%;margin-top:8px;">
            <table class="mvoa-table" style="width:100%;">
              <thead><tr><th>Request ID</th><th>Type</th><th>Amount</th><th>Paid</th></tr></thead>
              <tbody>
                ${combined.map(r => `
                  <tr>
                    <td>${escapeHtml(r.RequestID)}</td>
                    <td>${r._sign} ${escapeHtml(r._kind)}</td>
                    <td>${formatAmount(r.Amount)}</td>
                    <td>${formatDate(r.PaymentDate)}</td>
                  </tr>`).join('')}
              </tbody>
            </table>
            </div>` : `<p class="muted" style="margin-top:8px;">No Petty Cash Payments or Replenishments settled yet.</p>`}
        </div>`;
    }
    return '';
  }
  // ADDED Sept 2026 — click-to-expand for a single Budget Utilization
  // category row, showing exactly which requests (and at what counted
  // amount — see budgetConsumingEntriesFor) make up that category's
  // Consumed figure. Read-only.
  function dashboardCategoryDrilldownPanelHtml(category, fy) {
    const entries = budgetConsumingEntriesFor(category, fy);
    return `
      <div class="card" style="background:#f7f9fb;margin:6px 0 14px;">
        ${dashboardPanelHeaderHtml(`${escapeHtml(category)} — what makes up Consumed`, 'fin-dashboard-budget-drilldown-close')}
        ${entries.length ? `
          <div style="overflow-x:auto;width:100%;">
          <table class="mvoa-table" style="width:100%;">
            <thead><tr><th>Request ID</th><th>Type</th><th>Counted Amount</th><th>Why</th><th>Requested By</th><th>Date</th></tr></thead>
            <tbody>
              ${entries.map(e => `
                <tr>
                  <td>${escapeHtml(e.requestId)}</td>
                  <td>${escapeHtml(e.requestType)}${e.vendor ? ` <span class="muted">(${escapeHtml(e.vendor)})</span>` : ''}</td>
                  <td>${formatAmount(e.amountCounted)}</td>
                  <td class="muted">${escapeHtml(e.note)}</td>
                  <td>${escapeHtml(e.requestedBy)}</td>
                  <td>${formatDate(e.date)}</td>
                </tr>`).join('')}
            </tbody>
          </table>
          </div>` : `<p class="muted">Nothing counted against this category yet this FY.</p>`}
      </div>`;
  }
  function renderDashboardTab(body, container) {
    const fy = currentFY();
    const budgetRowsFy = budgetsCache.filter(b => b.FYYear === fy);
    const budgetTotals = budgetRowsFy.reduce((acc, b) => {
      const info = budgetInfoFor(b.Category, fy);
      acc.total += info.total; acc.consumed += info.consumed;
      return acc;
    }, { total: 0, consumed: 0 });
    const remaining = budgetTotals.total - budgetTotals.consumed;
    const utilizationPct = budgetTotals.total > 0 ? Math.round((budgetTotals.consumed / budgetTotals.total) * 100) : 0;

    const pendingApprovalAll = requestsCache.filter(r => r.Status === 'PendingApproval');
    const pendingApprovalSpendRows = pendingApprovalAll.filter(r => r.RequestType !== 'PaymentRequest');
    const pendingApprovalPaymentRows = pendingApprovalAll.filter(r => r.RequestType === 'PaymentRequest');

    const needsExpenseEntryRows = requestsCache.filter(r => r.Status === 'Approved' && !r.DisbursementStage && !requiresLinkedPaymentRequest(r) && !isSupersededByPaymentRequest(r));
    const pendingProcurementRows = requestsCache.filter(r => r.DisbursementStage === 'PendingProcurement');
    const needsCorrectionRows = requestsCache.filter(r => r.DisbursementStage === 'NeedsCorrection');
    const pendingTreasurerRows = requestsCache.filter(r => r.DisbursementStage === 'PendingTreasurer');
    const pendingPaymentRows = requestsCache.filter(r => r.DisbursementStage === 'PendingPayment');
    const awaitingDisbursementAmount = pendingPaymentRows.reduce((s, r) => s + (Number(r.Amount) || 0), 0);

    // Pipeline badges double as drill-downs — clicking one shows the actual
    // requests behind that count inline below the badges (dashboardDrilldownKey,
    // toggled by dashboardBadgeHtml's click handler further down). Keyed
    // object so the click handler can look the row list back up by key.
    const drilldownGroups = {
      pendingApprovalSpend: { label: 'Pending Approval to Spend', rows: pendingApprovalSpendRows },
      pendingApprovalPayment: { label: 'Pending Approval — Payment', rows: pendingApprovalPaymentRows },
      pendingProcurement: { label: 'Awaiting Purchase (Disbursement Officer)', rows: pendingProcurementRows },
      needsExpenseEntry: { label: 'Needs Expense Entry', rows: needsExpenseEntryRows },
      needsCorrection: { label: 'Needs Correction', rows: needsCorrectionRows },
      pendingTreasurer: { label: 'Pending Treasurer Review', rows: pendingTreasurerRows },
      pendingDisbursement: { label: 'Pending Disbursement', rows: pendingPaymentRows }
    };

    const now = new Date();
    const paidThisMonthRows = requestsCache.filter(r => {
      if (r.DisbursementStage !== 'Paid' || !r.PaymentDate) return false;
      const d = new Date(r.PaymentDate);
      return d.getMonth() === now.getMonth() && d.getFullYear() === now.getFullYear();
    });
    const paidThisMonthAmount = paidThisMonthRows.reduce((s, r) => s + (Number(r.Amount) || 0), 0);

    // Petty Cash now settles off a "Petty Cash Payment" Payment Request's
    // Treasurer-approved PaymentDate (see computeFloatBalance) rather than
    // the moment its Spend Approval — if any — is granted, same "this
    // month" convention as Paid This Month above.
    const pettyCashSpendThisMonthRows = requestsCache.filter(r => {
      if (!isPettyCashPaymentRequest(r) || r.Status !== 'Approved' || r.DisbursementStage !== 'Paid' || !r.PaymentDate) return false;
      const d = new Date(r.PaymentDate);
      return d.getMonth() === now.getMonth() && d.getFullYear() === now.getFullYear();
    });
    // REVISED Nov 2026 — once the Petty Cash register is in use, the tiles read
    // from it (entries recorded by the FM) instead of the old Payment Request flow.
    const pcLedgerNow = pcBuildLedger();
    const pcUsingRegister = !!pcLedgerNow.start;
    const pcCurMonth = pcLedgerNow.byMonth[currentMonthStr()];
    const pcSpendRows = pcCurMonth ? pcCurMonth.rows.filter(e => e.EntryType !== 'CashIn') : [];
    const pettyCashSpendThisMonthAmount = pcUsingRegister ? pcSpendRows.reduce((s, e) => s + pcAmt(e), 0)
      : pettyCashSpendThisMonthRows.reduce((s, r) => s + (Number(r.Amount) || 0), 0);
    const pettyCashSpendCount = pcUsingRegister ? pcSpendRows.length : pettyCashSpendThisMonthRows.length;
    const pettyCashBalance = pcUsingRegister ? (pcCurMonth ? pcCurMonth.closing : 0) : computeFloatBalance();

    // Oldest pending — every request still open (see isRequestTerminal,
    // which already covers every stage: PendingApproval, NeedsExpenseEntry,
    // NeedsCorrection, PendingTreasurer, PendingPayment), ranked by how
    // long it's sat since it last moved (or since submission if it never
    // has), oldest first. Deliberately reuses displayStatus() rather than
    // the approvals-dependent stageBadgeHtml/stageDescription — those need
    // an extra sheet read (FinanceApprovals) this dashboard doesn't
    // otherwise need, and displayStatus's coarser label is plenty for a
    // glance-only widget.
    const oldestPending = requestsCache.filter(r => !isRequestTerminal(r))
      .map(r => {
        const sinceDate = r.StageEnteredAt || r.RequestedDate;
        const daysPending = sinceDate ? Math.floor((now - new Date(sinceDate)) / 86400000) : 0;
        return Object.assign({}, r, { daysPending });
      })
      .sort((a, b) => b.daysPending - a.daysPending)
      .slice(0, 8);

    // Recent activity — most recently approved Schedule A/B/C spend
    // requests (Status flips to 'Approved' at the moment the chain
    // finishes, with StageEnteredAt stamped then too — see
    // settleFullyApproved — so that's the right field to sort "recently
    // approved" by, falling back to RequestedDate for any older row from
    // before StageEnteredAt existed), and last few actually paid.
    const recentApprovedSpend = requestsCache.filter(r => r.RequestType !== 'PaymentRequest' && r.Status === 'Approved')
      .sort(compareRequestedDesc)
      .slice(0, 5);
    const recentPaid = requestsCache.filter(r => r.DisbursementStage === 'Paid')
      .sort(compareRequestedDesc)
      .slice(0, 5);

    // The .card divs below get an explicit width:100%;box-sizing:border-box
    // — the shared .card class shrink-wraps to its own content's natural
    // width rather than filling its container, which is fine for a form
    // but left the Pipeline/Recent Activity cards visibly narrower than
    // the stat-tile row. That fix only works because the stat-tile row
    // itself is NOT percentage-sized — it establishes a real, definite
    // width for the shared parent (#fin-view-body) from its own content
    // (six flex items with a real min-width each), which the .card divs'
    // width:100% then resolves against. Giving the tile row ITSELF a
    // width:100%, or laying it out as a CSS Grid with auto-fit, both
    // remove that real anchor — auto-fit in particular resolves to a
    // single column when its container's width is indefinite (which it
    // is here, before the anchor exists), collapsing the whole dashboard
    // into one narrow stacked column. Learned that the hard way in
    // testing — keep the tile row as a plain, non-percentage-width flex
    // row.
    // Bundled once here so dashboardStatDrilldownPanelHtml (a plain,
    // non-nested function — see there) can read the exact same figures
    // the tiles above it show, without recomputing anything and without
    // ever being able to drift from them.
    const statCtx = {
      fy, budgetRowsFy, budgetTotals, remaining,
      pendingApprovalAll, pendingPaymentRows, paidThisMonthRows,
      pettyCashSpendThisMonthRows, pettyCashBalance,
      pcUsingRegister, pcSpendRows, pcCurMonth,
      pendingApprovalsStageMap: dashboardStatDrilldownStageMap
    };
    body.innerHTML = `
      <div style="display:flex;flex-wrap:wrap;gap:10px;margin-bottom:0;">
        ${dashboardStatTileHtml(`FY ${escapeHtml(fy)} Budget`, formatAmount(budgetTotals.total), null, null, 'fyBudget', dashboardStatDrilldownKey === 'fyBudget')}
        ${dashboardStatTileHtml('Spent (vs Budget)', formatAmount(budgetTotals.consumed), budgetRowsFy.length ? `${utilizationPct}% of budget` : 'no FY budget set yet', utilizationPct >= 90 ? '#b3261e' : utilizationPct >= 70 ? '#8a6d00' : '#1e6b33', 'spent', dashboardStatDrilldownKey === 'spent')}
        ${dashboardStatTileHtml('Remaining (Budget)', formatAmount(remaining), budgetRowsFy.length ? null : 'no FY budget set yet', remaining < 0 ? '#b3261e' : '#1e6b33', 'remaining', dashboardStatDrilldownKey === 'remaining')}
        ${dashboardStatTileHtml('Pending Approvals', String(pendingApprovalAll.length), `${pendingApprovalSpendRows.length} spend · ${pendingApprovalPaymentRows.length} payment`, null, 'pendingApprovals', dashboardStatDrilldownKey === 'pendingApprovals')}
        ${dashboardStatTileHtml('Awaiting Disbursement', formatAmount(awaitingDisbursementAmount), `${pendingPaymentRows.length} request(s)`, null, 'awaitingDisbursement', dashboardStatDrilldownKey === 'awaitingDisbursement')}
        ${dashboardStatTileHtml('Paid This Month', formatAmount(paidThisMonthAmount), `${paidThisMonthRows.length} payment(s)`, null, 'paidThisMonth', dashboardStatDrilldownKey === 'paidThisMonth')}
        ${dashboardStatTileHtml('Petty Cash Spend This Month', formatAmount(pettyCashSpendThisMonthAmount), `${pettyCashSpendCount} entr${pettyCashSpendCount === 1 ? 'y' : 'ies'}`, null, 'pettyCashSpendThisMonth', dashboardStatDrilldownKey === 'pettyCashSpendThisMonth')}
        ${dashboardStatTileHtml('Petty Cash Balance (with FM)', formatAmount(pettyCashBalance), pcUsingRegister ? 'cash on hand per the Petty Cash register' : `of ${formatAmount(PETTY_CASH_FLOAT_TARGET)} target float${pettyCashBalance < PETTY_CASH_OPERATIONAL_MIN ? ' — below minimum' : ''}`, (pcUsingRegister ? pettyCashBalance < 0 : pettyCashBalance < PETTY_CASH_OPERATIONAL_MIN) ? '#b3261e' : '#1e6b33', 'pettyCashBalance', dashboardStatDrilldownKey === 'pettyCashBalance')}
      </div>
      <div style="margin-bottom:16px;">
        ${dashboardStatDrilldownKey ? dashboardStatDrilldownPanelHtml(dashboardStatDrilldownKey, statCtx) : ''}
      </div>

      <div class="card" style="margin-bottom:16px;width:100%;box-sizing:border-box;">
        <h3 style="margin-top:0;">📊 Budget Utilization — FY ${escapeHtml(fy)}</h3>
        ${budgetRowsFy.length ? budgetRowsFy.map(b => {
          const info = budgetInfoFor(b.Category, fy);
          const pct = info.total > 0 ? Math.round((info.consumed / info.total) * 100) : 0;
          const isOpen = dashboardBudgetDrilldownCategory === b.Category;
          return `
            <div class="fin-dashboard-budget-row" data-category="${escapeHtml(b.Category)}" style="margin-bottom:10px;cursor:pointer;">
              <div class="mvoa-row" style="margin-bottom:3px;">
                <span style="font-size:0.85rem;">${escapeHtml(b.Category)} <span class="muted" style="font-size:0.7rem;">${isOpen ? '▲' : '▼'}</span></span>
                <span class="muted" style="font-size:0.78rem;">${formatAmount(info.consumed)} / ${formatAmount(info.total)} (${pct}%)</span>
              </div>
              ${dashboardBarHtml(info.consumed, info.total)}
            </div>
            ${isOpen ? dashboardCategoryDrilldownPanelHtml(b.Category, fy) : ''}`;
        }).join('') : `<p class="muted">No budget lines set up yet for FY ${escapeHtml(fy)} — see the 📊 Budget tab.</p>`}
      </div>

      <div class="card" style="margin-bottom:16px;width:100%;box-sizing:border-box;">
        <h3 style="margin-top:0;">🔄 Approval &amp; Payment Pipeline</h3>
        <div style="display:flex;flex-wrap:wrap;justify-content:flex-start;gap:8px;margin-bottom:14px;">
          ${dashboardBadgeHtml('pendingApprovalSpend', 'Pending Approval to Spend', pendingApprovalSpendRows.length, '#fdf1cf', '#8a6d00')}
          ${dashboardBadgeHtml('pendingApprovalPayment', 'Pending Approval — Payment', pendingApprovalPaymentRows.length, '#f0e6fb', '#6a3fa0')}
          ${dashboardBadgeHtml('pendingProcurement', 'Awaiting Purchase', pendingProcurementRows.length, '#fdf1cf', '#8a6d00')}
          ${dashboardBadgeHtml('needsExpenseEntry', 'Needs Expense Entry', needsExpenseEntryRows.length, '#fdf1cf', '#8a6d00')}
          ${dashboardBadgeHtml('needsCorrection', 'Needs Correction', needsCorrectionRows.length, '#fbeaea', '#a32d2d')}
          ${dashboardBadgeHtml('pendingTreasurer', 'Pending Treasurer Review', pendingTreasurerRows.length, '#fdf1cf', '#8a6d00')}
          ${dashboardBadgeHtml('pendingDisbursement', 'Pending Disbursement', pendingPaymentRows.length, '#e6f1fb', '#185fa5')}
        </div>
        ${dashboardDrilldownKey && drilldownGroups[dashboardDrilldownKey] ? dashboardDrilldownPanelHtml(drilldownGroups[dashboardDrilldownKey], dashboardDrilldownKey) : ''}
        <p class="muted" style="font-size:0.8rem;margin-bottom:6px;">Oldest still-open requests, across every stage:</p>
        ${oldestPending.length ? `
          <div style="overflow-x:auto;width:100%;">
          <table class="mvoa-table" style="width:100%;">
            <thead><tr><th>Category</th><th>Amount</th><th>Requested By</th><th>Status</th><th>Days Pending</th></tr></thead>
            <tbody>
              ${oldestPending.map(r => `
                <tr>
                  <td>${escapeHtml(r.Category)}${r.Vendor ? ` <span class="muted">(${escapeHtml(r.Vendor)})</span>` : ''}</td>
                  <td>${formatAmount(r.Amount)}</td>
                  <td>${escapeHtml(r.RequestedBy)}</td>
                  <td>${displayStatus(r)}</td>
                  <td style="font-weight:700;color:${r.daysPending >= 14 ? '#b3261e' : r.daysPending >= 7 ? '#8a6d00' : 'inherit'};">${r.daysPending}</td>
                </tr>`).join('')}
            </tbody>
          </table>
          </div>` : `<p class="muted">Nothing currently open — every request is either Paid or Rejected.</p>`}
      </div>

      <div class="card" style="width:100%;box-sizing:border-box;">
        <h3 style="margin-top:0;">🕘 Recent Activity</h3>
        <div style="display:grid;grid-template-columns:repeat(auto-fit, minmax(220px, 1fr));gap:16px;">
          <div>
            <strong style="font-size:0.85rem;">📝 Recent Approval to Spend</strong>
            ${recentApprovedSpend.length ? `<div class="muted" style="font-size:0.8rem;margin-top:4px;">${recentApprovedSpend.map(r => `${escapeHtml(r.Category)} — ${formatAmount(r.Amount)} — initiated ${formatDate(r.RequestedDate)}`).join('<br>')}</div>` : `<p class="muted" style="font-size:0.8rem;margin-top:4px;">None yet.</p>`}
          </div>
          <div>
            <strong style="font-size:0.85rem;">💰 Recently Paid</strong>
            ${recentPaid.length ? `<div class="muted" style="font-size:0.8rem;margin-top:4px;">${recentPaid.map(r => `${escapeHtml(r.Category)} — ${formatAmount(r.Amount)} — initiated ${formatDate(r.RequestedDate)}${(r.PaymentDate || r.ClosedDate) ? ' · paid ' + formatDate(r.PaymentDate || r.ClosedDate) : ''}`).join('<br>')}</div>` : `<p class="muted" style="font-size:0.8rem;margin-top:4px;">None yet.</p>`}
          </div>
        </div>
      </div>
    `;
    body.querySelectorAll('.fin-dashboard-badge').forEach(btn => {
      btn.addEventListener('click', () => {
        const key = btn.dataset.key;
        if (dashboardDrilldownKey === key) {
          dashboardDrilldownKey = null;
          dashboardDrilldownStageMap = null;
          renderDashboardTab(body, container);
          return;
        }
        dashboardDrilldownKey = key;
        dashboardDrilldownStageMap = null; // re-render now with the row list, "Loading…" for the stage column if applicable
        renderDashboardTab(body, container);
        if (APPROVAL_STAGE_GROUP_KEYS.includes(key)) {
          const rows = drilldownGroups[key].rows;
          MVOA.sheetsRead(TAB_APPROVALS).then(approvalRows => {
            if (dashboardDrilldownKey !== key) return; // user switched away while this was in flight
            const allApprovals = approvalRows.slice(1).map((r, i) => rowToObj(APPROVAL_COLS, r, i + 2));
            const map = {};
            rows.forEach(r => {
              const approvalsForReq = allApprovals.filter(a => a.RequestID === r.RequestID);
              let text = stageDescription(r, approvalsForReq).text;
              // stageDescription's "Sent back to you" is written from the
              // requester's own point of view (correct in their My Requests
              // screen) — but this dashboard is viewed by anyone with Finance
              // access, not just the requester, so "you" here is ambiguous.
              // Name the actual requester instead: the ball is with them,
              // not with any approver, until they correct and resubmit.
              text = text.replace(/^🔁 Sent back to you/, `🔁 With Requester (${escapeHtml(r.RequestedBy)}) — sent back for correction`);
              map[r.RequestID] = text;
            });
            dashboardDrilldownStageMap = map;
            renderDashboardTab(body, container);
          }).catch(() => { /* leave the generic status showing on failure */ });
        }
      });
    });
    const closeBtn = body.querySelector('#fin-dashboard-drilldown-close');
    if (closeBtn) closeBtn.addEventListener('click', () => { dashboardDrilldownKey = null; dashboardDrilldownStageMap = null; renderDashboardTab(body, container); });

    // Top stat tile row — click-to-expand (read-only breakdown of that
    // tile's figure). Same toggle-off-if-already-open pattern as the
    // Pipeline badges above, but its own independent state so it doesn't
    // fight with that section for the screen.
    body.querySelectorAll('.fin-dashboard-stat-tile').forEach(tile => {
      tile.addEventListener('click', () => {
        const key = tile.dataset.key;
        if (dashboardStatDrilldownKey === key) {
          dashboardStatDrilldownKey = null;
          dashboardStatDrilldownStageMap = null;
          renderDashboardTab(body, container);
          return;
        }
        dashboardStatDrilldownKey = key;
        dashboardStatDrilldownStageMap = null; // re-render now with "Loading…" for Pending With if applicable
        renderDashboardTab(body, container);
        // "Pending With" for the combined Pending Approvals tile needs
        // FinanceApprovals (who's approved so far) — same lazy fetch, on
        // open only, as the Pipeline badges' own stage map above.
        // stageDescription() handles both Spend-Approval and Payment
        // Request rows, so one fetch/map covers the whole tile even
        // though pendingApprovalAll mixes both types.
        if (key === 'pendingApprovals') {
          const rows = pendingApprovalAll;
          MVOA.sheetsRead(TAB_APPROVALS).then(approvalRows => {
            if (dashboardStatDrilldownKey !== key) return; // user switched away while this was in flight
            const allApprovals = approvalRows.slice(1).map((r, i) => rowToObj(APPROVAL_COLS, r, i + 2));
            const map = {};
            rows.forEach(r => {
              const approvalsForReq = allApprovals.filter(a => a.RequestID === r.RequestID);
              let text = stageDescription(r, approvalsForReq).text;
              // Same requester-facing rewrite as the Pipeline badges'
              // stage map — see there for why "you" is ambiguous here.
              text = text.replace(/^🔁 Sent back to you/, `🔁 With Requester (${escapeHtml(r.RequestedBy)}) — sent back for correction`);
              map[r.RequestID] = text;
            });
            dashboardStatDrilldownStageMap = map;
            renderDashboardTab(body, container);
          }).catch(() => { /* leave the generic status showing on failure */ });
        }
      });
    });
    const statCloseBtn = body.querySelector('#fin-dashboard-stat-drilldown-close');
    if (statCloseBtn) statCloseBtn.addEventListener('click', (e) => { e.stopPropagation(); dashboardStatDrilldownKey = null; renderDashboardTab(body, container); });

    // Budget Utilization category rows — click-to-expand the individual
    // requests behind that category's Consumed figure.
    body.querySelectorAll('.fin-dashboard-budget-row').forEach(row => {
      row.addEventListener('click', () => {
        const category = row.dataset.category;
        dashboardBudgetDrilldownCategory = dashboardBudgetDrilldownCategory === category ? null : category;
        renderDashboardTab(body, container);
      });
    });
    const budgetCloseBtn = body.querySelector('#fin-dashboard-budget-drilldown-close');
    if (budgetCloseBtn) budgetCloseBtn.addEventListener('click', (e) => { e.stopPropagation(); dashboardBudgetDrilldownCategory = null; renderDashboardTab(body, container); });
  }

  // ───────────────────────────────────────────────────────────
  // SUBMIT — Schedule D "New Payment Request" form. Separate from
  // renderSubmitForm() below (Schedule A/B/C spend requests) — this one
  // picks a Payment Type (not an amount-tiered Category), optionally
  // looks up an existing FinanceContracts row to pull in the vendor and
  // check it's still valid, and routes through the FM→OpsHead→Secretary
  // →Treasurer→President chain instead of Administrative/Financial/EC/AGM.
  // ───────────────────────────────────────────────────────────
  let paymentPendingAttachments = [];
  let selectedContractId = '';
  // The direct "Link to Approval to Spend" counterpart to selectedContractId
  // — mutually exclusive with it (picking one clears the other, see
  // refreshContractPicker/refreshSpendRequestPicker below): a Contract's
  // own ApprovedRequestID already carries the spend-approval reference, so
  // there's nothing meaningful about linking both at once.
  let selectedLinkedSpendRequestId = '';
  let sentBackPendingAttachments = {}; // { [requestId]: pendingAttachment[] } — see renderSentBack
  let procurementPendingAttachments = {}; // { [requestId]: pendingAttachment[] } — see renderPayments' "awaiting purchase" section / submitProcurement
  let paymentIsGoodsProcurement = false;

  // Which Schedule A/B/C spend Category(ies) a Payment Type is paid
  // against — see the SpendCategory column comment on PAYMENT_RULE_COLS.
  function spendCategoriesForPaymentType(paymentType) {
    const rule = paymentRuleFor(paymentType);
    return (rule.SpendCategory || '').split(',').map(s => s.trim()).filter(Boolean);
  }
  // Approval-to-Spend requests eligible for the direct-link picker — any
  // Schedule A/B/C request (never a PaymentRequest itself) that's fully
  // Approved. Not narrowed to "not yet linked to a payment": an AMC or a
  // CAPEX approval can legitimately back more than one payment over its
  // life (installments, a multi-year AMC's several payment cycles), so
  // the same Approval-to-Spend has to stay pickable more than once.
  function eligibleSpendRequestsForLinking() {
    // ADDED Sept 2026: a Disabled ATS is explicitly closed to new linked
    // Payment Requests — see the 'Disabled' REQUEST_COLS comment and
    // toggleDisableAts. Still fully visible everywhere else; just no
    // longer offered in this picker.
    return requestsCache.filter(r => r.RequestType !== 'PaymentRequest' && r.Status === 'Approved' && !isAtsDisabled(r))
      .sort((a, b) => (b.RequestedDate || '').localeCompare(a.RequestedDate || ''));
  }

  // Total already committed against a single Approval-to-Spend, across
  // EVERY Payment Request linked to it (an ATS can legitimately back more
  // than one payment — installments, a multi-year AMC's cycles — see
  // eligibleSpendRequestsForLinking's comment). Sept 2026 fix: the
  // "exceeds approved spend" flag used to compare only ONE payment
  // request's own amount against the ATS amount, so two ₹15,000 payments
  // against a ₹20,000 approval each individually looked fine and the
  // ₹10,000 cumulative overrun went completely unflagged. Now every
  // check sums ALL non-Rejected linked payments (a still-approving one
  // already represents an intended draw, so it counts before it's even
  // finished its own chain) — `excludeRequestId` lets an EXISTING payment
  // request leave itself out of "the others" when it re-adds its own
  // amount back in, so it isn't counted twice.
  function totalPaymentsAgainstSpend(atsRequestId, excludeRequestId) {
    return requestsCache
      .filter(p => p.RequestType === 'PaymentRequest' && p.LinkedSpendRequestID === atsRequestId &&
        p.Status !== 'Rejected' && p.RequestID !== excludeRequestId)
      .reduce((sum, p) => sum + (Number(p.Amount) || 0), 0);
  }

  function renderPaymentRequestForm(body, container) {
    if (!paymentRulesCache.length) {
      body.innerHTML = `<p class="muted">Payment Requests aren't set up yet — add rows to the <strong>FinancePaymentRules</strong> sheet (one per Schedule D Payment Type) to enable this.</p>`;
      return;
    }
    // Petty Cash Payment / Replenishment are no longer raised as Payment Requests (Nov 2026) —
    // Petty Cash is recorded in the Petty Cash register instead.
    const paymentTypes = [...new Set(paymentRulesCache.map(r => r.PaymentType))]
      .filter(t => t !== PETTY_CASH_PAYMENT_TYPE && t !== PETTY_CASH_REPLENISHMENT_PAYMENT_TYPE)
      .sort((a, b) => a.localeCompare(b));
    body.innerHTML = `
      <div class="card" style="max-width:560px;margin:0;">
        <label>Payment Type
          <select id="pr-type">
            <option value="">— Select —</option>
            ${paymentTypes.map(t => `<option value="${escapeHtml(t)}">${escapeHtml(t)}</option>`).join('')}
          </select>
        </label>
        <div id="pr-contract-wrap"></div>
        <div id="pr-spend-wrap"></div>
        <label>Amount (₹)
          <input id="pr-amount" type="number" min="0" step="1" placeholder="0" style="-moz-appearance:textfield;" onwheel="this.blur()">
        </label>
        <div id="pr-spend-amount-note"></div>
        <div id="pr-overage-justification-wrap"></div>
        <label id="pr-vendor-label">Vendor / Payee
          <input id="pr-vendor" type="text" placeholder="e.g. ABC Electricals">
        </label>
        <label>Description
          <textarea id="pr-desc" rows="2" placeholder="What is this payment for?"></textarea>
        </label>
        <div id="pr-wcc-wrap"></div>
        <div id="pr-rule-preview"></div>
        <div style="margin-top:12px;">
          <p class="muted" id="pr-attachments-label" style="margin:0 0 6px;">Attachments</p>
          <div id="pr-attachment-chips"></div>
          <div id="pr-attachment-btns" style="display:flex;gap:8px;flex-wrap:wrap;margin-top:6px;"></div>
        </div>
        <button id="pr-submit-btn" class="btn-primary">Submit Payment Request</button>
        <p class="error-text" id="pr-form-error"></p>
      </div>
    `;
    paymentPendingAttachments = [];
    selectedContractId = '';
    selectedLinkedSpendRequestId = '';
    paymentIsGoodsProcurement = false;
    // Tracks whether the overage-justification textarea is currently on
    // screen — refreshPreview() only rebuilds it when this actually
    // changes (over → not-over or vice versa), never on every amount
    // keystroke, so whatever the requester has already typed into it
    // isn't wiped out mid-sentence by the next digit they type into
    // Amount. Reset fresh each time this form is (re)rendered.
    let overageJustificationVisible = false;
    renderDocAttachmentPicker(body, '#pr-attachment-chips', '#pr-attachment-btns', paymentPendingAttachments, [], 4);

    const typeEl = body.querySelector('#pr-type');
    const amtEl = body.querySelector('#pr-amount');
    const vendorEl = body.querySelector('#pr-vendor');
    const descEl = body.querySelector('#pr-desc');
    const contractWrap = body.querySelector('#pr-contract-wrap');
    const spendWrap = body.querySelector('#pr-spend-wrap');
    const previewEl = body.querySelector('#pr-rule-preview');
    const labelEl = body.querySelector('#pr-attachments-label');

    // Both pickers are filtered to the currently-selected Payment Type's
    // mapped spend Category(ies) (see SpendCategory) — so a payment filed
    // as "AMC Payments" simply can't be linked to a CAPEX-approved
    // Contract or Approval-to-Spend by mistake; the option never appears.
    // If SpendCategory hasn't been filled in yet for this Payment Type,
    // both fall back to showing everything unfiltered rather than
    // silently hiding the right option because of an incomplete mapping.
    function refreshContractPicker() {
      if (!contractsCache.length) { contractWrap.innerHTML = ''; return; }
      const type = typeEl.value;
      const mapped = type ? spendCategoriesForPaymentType(type) : [];
      // Falls back to showing everything whenever the filtered result
      // comes up EMPTY — not just when SpendCategory is blank. A typo'd
      // or not-yet-registered category would otherwise filter down to
      // zero options and silently look like "nothing to link" instead of
      // the mapping being wrong — better to show more than to hide
      // everything and let a real Contract go unlinked because of it.
      const filtered = mapped.length ? contractsCache.filter(c => mapped.includes(c.Category)) : [];
      const pool = filtered.length ? filtered : contractsCache;
      contractWrap.innerHTML = `
        <label>Link to an existing Contract (optional)
          <select id="pr-contract">
            <option value="">— None / enter vendor manually —</option>
            ${pool.slice().sort((a, b) => (a.Vendor || '').localeCompare(b.Vendor || '')).map(c => `<option value="${escapeHtml(c.ContractID)}" ${c.ContractID===selectedContractId?'selected':''}>${escapeHtml(c.Vendor)} — ${escapeHtml(c.Nature || c.Category)}${c.EndDate ? ' (valid to ' + escapeHtml(c.EndDate) + ')' : ' (open-ended)'}</option>`).join('')}
          </select>
        </label>
        ${type && !filtered.length ? `<p class="muted" style="margin:2px 0 6px;font-size:0.75rem;">Showing all contracts — ${mapped.length ? `none are registered under "${escapeHtml(mapped.join(', '))}" yet` : `no spend-category mapping set yet for "${escapeHtml(type)}"`} (FinancePaymentRules.SpendCategory).</p>` : ''}
        <div id="pr-contract-status"></div>`;
      const sel = contractWrap.querySelector('#pr-contract');
      const statusEl = contractWrap.querySelector('#pr-contract-status');
      sel.addEventListener('change', () => {
        selectedContractId = sel.value;
        const c = contractsCache.find(x => x.ContractID === selectedContractId);
        if (!c) { statusEl.innerHTML = ''; return; }
        // Mutually exclusive with the Approval-to-Spend picker below — a
        // Contract's own ApprovedRequestID already carries the spend-
        // approval reference, so linking both at once would be redundant.
        selectedLinkedSpendRequestId = '';
        refreshSpendRequestPicker();
        vendorEl.value = c.Vendor;
        const today = new Date(); today.setHours(0, 0, 0, 0);
        const expired = c.EndDate && new Date(c.EndDate) < today;
        const terminated = String(c.Status).toLowerCase() === 'terminated';
        statusEl.innerHTML = (expired || terminated) ? `
          <p class="error-text" style="margin:4px 0;">⚠️ This contract ${terminated ? 'is marked Terminated' : `expired on ${escapeHtml(c.EndDate)}`}. Per Schedule D, payment requires an approved commitment — check with the Secretary/Treasurer before proceeding, or renew the contract via New Request first.</p>
        ` : `<p class="muted" style="margin:4px 0;color:green;">✓ Contract valid${c.EndDate ? ' until ' + escapeHtml(c.EndDate) : ' (open-ended)'}.</p>`;
      });
    }

    // Direct counterpart to refreshContractPicker — for adhoc/one-off/
    // CAPEX/Miscellaneous payments that have a real Approval-to-Spend
    // behind them but never went through the Contracts registry (no
    // Work Order/AMC/agreement to point to instead).
    function refreshSpendRequestPicker() {
      const eligible = eligibleSpendRequestsForLinking();
      if (!eligible.length) { spendWrap.innerHTML = ''; return; }
      const type = typeEl.value;
      const mapped = type ? spendCategoriesForPaymentType(type) : [];
      // Same "never filter down to zero" fallback as refreshContractPicker.
      const filtered = mapped.length ? eligible.filter(r => mapped.includes(r.Category)) : [];
      const pool = filtered.length ? filtered : eligible;
      spendWrap.innerHTML = `
        <label>Link to an Approval to Spend (optional — for payments with no Contract/Work Order)
          <select id="pr-spend-request">
            <option value="">— None —</option>
            ${pool.map(r => `<option value="${escapeHtml(r.RequestID)}" ${r.RequestID===selectedLinkedSpendRequestId?'selected':''}>${escapeHtml(r.RequestID)} — ${escapeHtml(r.Category)} — ${escapeHtml(r.Vendor || '')} — ${formatAmount(r.Amount)} (${formatDate(r.RequestedDate)})</option>`).join('')}
          </select>
        </label>
        ${type && !filtered.length ? `<p class="muted" style="margin:2px 0 6px;font-size:0.75rem;">Showing all approved requests — ${mapped.length ? `none are approved under "${escapeHtml(mapped.join(', '))}" yet` : `no spend-category mapping set yet for "${escapeHtml(type)}"`} (FinancePaymentRules.SpendCategory).</p>` : ''}`;
      const sel = spendWrap.querySelector('#pr-spend-request');
      sel.addEventListener('change', () => {
        selectedLinkedSpendRequestId = sel.value;
        if (selectedLinkedSpendRequestId) {
          // Mutually exclusive with the Contract picker above.
          selectedContractId = '';
          refreshContractPicker();
          const r = requestsCache.find(x => x.RequestID === selectedLinkedSpendRequestId);
          if (r && r.Vendor) vendorEl.value = r.Vendor;
          // Carries over the original spend approval's own Description as
          // a starting point — the requester can edit or overwrite it,
          // same as Vendor above, rather than retyping the same context
          // that's already sitting right there on the linked request.
          if (r && r.Description) descEl.value = r.Description;
        }
        refreshPreview(); // updates the Approved-to-Spend amount note / over-amount flag right away
      });
    }

    function refreshPreview() {
      body.querySelector('#pr-form-error').textContent = '';
      const type = typeEl.value;
      const wccWrap = body.querySelector('#pr-wcc-wrap');
      const vendorLabel = body.querySelector('#pr-vendor-label');
      if (!type) { previewEl.innerHTML = ''; labelEl.textContent = 'Attachments'; wccWrap.innerHTML = ''; if (vendorLabel) vendorLabel.style.display = ''; return; }
      const rule = paymentRuleFor(type);
      let amount = Number(amtEl.value) || 0;
      const isReplenishment = type === PETTY_CASH_REPLENISHMENT_PAYMENT_TYPE;

      // Petty Cash Replenishment: no vendor (internal float top-up), and
      // shows the same Float Balance context New Request used to show
      // when this lived there — moved here since it's purely a
      // payment-release workflow (Secretary→Treasurer→Payments tab), not
      // a spend-approval one.
      if (vendorLabel) vendorLabel.style.display = isReplenishment ? 'none' : '';
      if (isReplenishment) {
        const balance = computeFloatBalance();
        const inFlight = inFlightReplenishment();
        const maxAllowed = Math.max(0, PETTY_CASH_FLOAT_TARGET - balance);
        // Bug found in testing: the amount was only auto-filled once and
        // stayed freely editable afterward, so someone could type in
        // ₹17,000 against a ₹15,000 float — there's no legitimate reason
        // for this to be anything other than exactly the shortfall, so
        // it's now always recomputed and the field disabled rather than
        // just suggested. Also enforces the real trigger condition —
        // Replenishment isn't due at all while the float is still at or
        // above the ₹2,000 operational minimum, not just "whatever amount
        // someone feels like submitting."
        if (inFlight) {
          amtEl.disabled = true;
          wccWrap.innerHTML = `<p class="error-text" style="margin:8px 0;">⚠️ A Replenishment request (${formatAmount(inFlight.Amount)}) is already in progress — please wait for it to be fully paid out before submitting another.</p>`;
        } else if (balance >= PETTY_CASH_OPERATIONAL_MIN) {
          amtEl.disabled = true;
          amtEl.value = '';
          wccWrap.innerHTML = `<p class="error-text" style="margin:8px 0;">⚠️ Float Balance is ${formatAmount(balance)} — still at or above the ₹${PETTY_CASH_OPERATIONAL_MIN.toLocaleString('en-IN')} operational minimum. Replenishment isn't due yet.</p>`;
        } else {
          amtEl.disabled = true;
          amtEl.value = maxAllowed;
          amount = maxAllowed;
          wccWrap.innerHTML = `
            <p class="muted" style="margin:8px 0;">Float Balance: <strong style="color:#b3261e;">${formatAmount(balance)}</strong> of ${formatAmount(PETTY_CASH_FLOAT_TARGET)}</p>
            <p class="muted" style="margin:8px 0;">Amount is fixed at the shortfall needed to restore the float to ${formatAmount(PETTY_CASH_FLOAT_TARGET)} — not editable.</p>`;
        }
      } else {
        amtEl.disabled = false;
        if (isWccPaymentType(type)) {
          // R&M/CAPEX only: goods-procurement toggle changes which documents
          // apply (see effectiveDocsForPayment/Governance Note 5).
          wccWrap.innerHTML = `
            <label style="display:flex;align-items:center;gap:8px;margin:8px 0;">
              <input type="checkbox" id="pr-goods-procurement" ${paymentIsGoodsProcurement ? 'checked' : ''}>
              This is procurement of goods (not works/services), verified via Goods Receipt / Material Receipt (FIN-F-005)
            </label>`;
          wccWrap.querySelector('#pr-goods-procurement').addEventListener('change', (e) => {
            paymentIsGoodsProcurement = e.target.checked;
            refreshPreview();
          });
        } else {
          wccWrap.innerHTML = '';
          paymentIsGoodsProcurement = false;
        }
      }
      // Shows the linked Approval-to-Spend's own approved amount right
      // next to the Amount field, and flags it plainly when this payment
      // — ADDED TO every other payment already linked to the same ATS —
      // would push the running total past that approved amount. The
      // requester (and whoever approves it) should see the cumulative
      // mismatch before submitting, not discover it later reconciling
      // budget consumption against actual spend. Only meaningful for the
      // direct Approval-to-Spend link — a Contract is an ongoing
      // agreement, not a single fixed amount to compare against.
      const spendNoteEl = body.querySelector('#pr-spend-amount-note');
      const justWrap = body.querySelector('#pr-overage-justification-wrap');
      if (spendNoteEl) {
        const linkedAts = selectedLinkedSpendRequestId ? requestsCache.find(r => r.RequestID === selectedLinkedSpendRequestId) : null;
        if (linkedAts) {
          const atsAmount = Number(linkedAts.Amount) || 0;
          const alreadyLinked = totalPaymentsAgainstSpend(linkedAts.RequestID);
          const cumulativeTotal = alreadyLinked + amount;
          const over = amount > 0 && cumulativeTotal > atsAmount;
          spendNoteEl.innerHTML = `
            <p class="muted" style="margin:4px 0;">Approved to Spend (${escapeHtml(linkedAts.RequestID)}): <strong>${formatAmount(atsAmount)}</strong>${alreadyLinked > 0 ? ` — already committed by other payment request(s): <strong>${formatAmount(alreadyLinked)}</strong>` : ''}</p>
            ${over ? `<p class="error-text" style="margin:4px 0;">⚠️ Adding this payment request (${formatAmount(amount)}) brings the total against this approval to ${formatAmount(cumulativeTotal)}, exceeding the approved spend (${formatAmount(atsAmount)} — ${escapeHtml(linkedAts.RequestID)}).</p>` : ''}
          `;
          // Only (re)built the moment "over" actually changes — see the
          // overageJustificationVisible comment above. Rebuilding this on
          // every keystroke of Amount would wipe out whatever the
          // requester has already typed here.
          if (justWrap) {
            if (over && !overageJustificationVisible) {
              justWrap.innerHTML = `
                <label>Justification for exceeding approved spend
                  <textarea id="pr-overage-justification" rows="2" placeholder="Why is this payment more than the approved spend amount?"></textarea>
                </label>`;
              overageJustificationVisible = true;
            } else if (!over && overageJustificationVisible) {
              justWrap.innerHTML = '';
              overageJustificationVisible = false;
            }
          }
        } else {
          spendNoteEl.innerHTML = '';
          if (justWrap && overageJustificationVisible) { justWrap.innerHTML = ''; overageJustificationVisible = false; }
        }
      }
      const docs = effectiveDocsForPayment(type, amount, paymentIsGoodsProcurement);
      previewEl.innerHTML = `
        <div class="mvoa-list-item" style="margin-top:10px;">
          <p style="margin:0 0 6px;font-weight:600;">This payment will need:</p>
          ${rule.FMRequired === 'Yes' ? '<p class="muted" style="margin:2px 0;">FM Verification (Receipt / Service Verification)</p>' : ''}
          ${rule.OpsHeadRequired === 'Yes' ? '<p class="muted" style="margin:2px 0;">Operations Head — Technical Acceptance</p>' : ''}
          ${rule.SecretaryRequired === 'Yes' ? '<p class="muted" style="margin:2px 0;">Secretary — Admin Approval</p>' : ''}
          ${rule.PresidentRequired === 'Yes' ? '<p class="muted" style="margin:2px 0;">President Approval</p>' : ''}
          <p class="muted" style="margin:2px 0;">Treasurer — reviews and signs off the Expense Sheet entry once the Accountant logs it</p>
          ${docs.length ? `<p class="muted" style="margin:6px 0 0;">Minimum documents: ${docs.map(escapeHtml).join(', ')}${isWccPaymentType(type) && !paymentIsGoodsProcurement ? (amount > WCC_THRESHOLD ? ' (WCC required — over ₹50,000)' : ' (WCC not required — ₹50,000 or under)') : ''}${isDocsConfirmationOnly(docs) ? ' — confirm with the checkbox below, no attachment needed.' : ''}</p>` : ''}
          ${isDocsConfirmationOnly(docs) ? `
            <label style="display:flex;align-items:center;gap:8px;margin-top:8px;">
              <input type="checkbox" id="pr-docs-confirmed">
              ✅ Original documents submitted to Accountant
            </label>` : ''}
        </div>`;
      // Requires an attachment for each listed document (capped at 4,
      // matching the existing Schedule A/B/C flow's pattern) rather than
      // a flat "1 required" regardless of how many are actually listed —
      // bug found in testing: a payment type listing 3 documents was only
      // asking for 1 attachment. Note: verification-type items in the
      // list (e.g. "Service Verification") count toward this too for now,
      // since there's no reliable way to tell those apart from real
      // documents (invoices, WCC, delivery slips) just from the text —
      // in practice that just means a photo can stand in as evidence.
      // A pure confirmation doc (Petty Cash Replenishment's "Original
      // Documents Submitted to Accountant") needs a checkbox, not a file.
      const minAttachments = isDocsConfirmationOnly(docs) ? 0 : (docs.length === 1 && docs[0].trim() === '-') ? 0 : Math.min(docs.length, 4);
      labelEl.parentElement.style.display = isDocsConfirmationOnly(docs) ? 'none' : '';
      labelEl.textContent = minAttachments > 0 ? `Attachments — at least ${minAttachments} required (see documents needed above)` : 'Attachments (optional)';
      renderDocAttachmentPicker(body, '#pr-attachment-chips', '#pr-attachment-btns', paymentPendingAttachments, docs, 4);
    }

    typeEl.addEventListener('change', () => {
      // Changing Payment Type re-scopes both link pickers to a different
      // spend category — whatever was previously selected may not even
      // be in the new list, so clear both rather than leave a stale,
      // now-invisible selection silently still attached to the request.
      selectedContractId = '';
      selectedLinkedSpendRequestId = '';
      refreshPreview();
      refreshContractPicker();
      refreshSpendRequestPicker();
    });
    amtEl.addEventListener('input', refreshPreview);
    refreshContractPicker();
    refreshSpendRequestPicker();

    body.querySelector('#pr-submit-btn').addEventListener('click', () => submitPaymentRequest(body, container));
  }

  let isPaymentSubmitting = false;
  async function submitPaymentRequest(body, container) {
    if (isPaymentSubmitting) return;
    isPaymentSubmitting = true;
    try { await doSubmitPaymentRequest(body, container); }
    finally { isPaymentSubmitting = false; }
  }

  async function doSubmitPaymentRequest(body, container) {
    const submitBtn = body.querySelector('#pr-submit-btn');
    const errEl = body.querySelector('#pr-form-error');
    errEl.textContent = '';
    const paymentType = body.querySelector('#pr-type').value;
    const amount = Number(body.querySelector('#pr-amount').value) || 0;
    const vendor = body.querySelector('#pr-vendor').value.trim();
    const desc = body.querySelector('#pr-desc').value.trim();

    if (!paymentType) { errEl.textContent = 'Please select a Payment Type.'; return; }
    if (amount <= 0) { errEl.textContent = 'Please enter an amount greater than zero.'; return; }
    const isReplenishment = paymentType === PETTY_CASH_REPLENISHMENT_PAYMENT_TYPE;
    if (!vendor && !isReplenishment) { errEl.textContent = 'Please enter a Vendor / Payee.'; return; }
    if (isReplenishment) {
      const balance = computeFloatBalance();
      const maxAllowed = Math.max(0, PETTY_CASH_FLOAT_TARGET - balance);
      const inFlight = inFlightReplenishment();
      if (inFlight) {
        errEl.textContent = `A Replenishment request (${formatAmount(inFlight.Amount)}, submitted ${formatDate(inFlight.RequestedDate)}) is already in progress — please wait for it to be fully paid out before submitting another.`;
        return;
      }
      if (balance >= PETTY_CASH_OPERATIONAL_MIN) {
        errEl.textContent = `Float Balance is ${formatAmount(balance)} — still at or above the ₹${PETTY_CASH_OPERATIONAL_MIN.toLocaleString('en-IN')} operational minimum. Replenishment isn't due yet.`;
        return;
      }
      if (amount !== maxAllowed) {
        errEl.textContent = `Replenishment amount must restore the float to exactly ${formatAmount(PETTY_CASH_FLOAT_TARGET)} — that's ${formatAmount(maxAllowed)}, not ${formatAmount(amount)}.`;
        return;
      }
    }

    const rule = paymentRuleFor(paymentType);
    const docs = effectiveDocsForPayment(paymentType, amount, paymentIsGoodsProcurement);
    if (isDocsConfirmationOnly(docs)) {
      const confirmBox = body.querySelector('#pr-docs-confirmed');
      if (!confirmBox || !confirmBox.checked) {
        errEl.textContent = 'Please confirm that the original documents have been submitted to the Accountant.';
        return;
      }
    }
    const minAttachments = isDocsConfirmationOnly(docs) ? 0 : (docs.length === 1 && docs[0].trim() === '-') ? 0 : Math.min(docs.length, 4);
    if (paymentPendingAttachments.length < minAttachments) {
      errEl.textContent = `This payment type requires at least ${minAttachments} attachment(s): ${docs.join(', ')}.`;
      return;
    }
    if (rule.RequiresContractLookup === 'Yes' && !selectedContractId && !selectedLinkedSpendRequestId) {
      errEl.textContent = 'This payment type requires linking to a Contract or an Approval to Spend before it can be submitted.';
      return;
    }
    // Mirrors the red flag shown live on this form (see refreshPreview) —
    // re-checked here at submit time too, since the linked request or
    // amount could have changed since the flag last redrew. Required,
    // not optional: a payment that knowingly exceeds what was approved
    // needs an explanation on record, not just a number in a cell.
    const linkedAtsForSubmit = selectedLinkedSpendRequestId ? requestsCache.find(r => r.RequestID === selectedLinkedSpendRequestId) : null;
    const isOverApprovedSpend = !!(linkedAtsForSubmit &&
      (totalPaymentsAgainstSpend(linkedAtsForSubmit.RequestID) + amount) > (Number(linkedAtsForSubmit.Amount) || 0));
    const overageJustification = isOverApprovedSpend ? (body.querySelector('#pr-overage-justification')?.value || '').trim() : '';
    if (isOverApprovedSpend && !overageJustification) {
      errEl.textContent = 'This payment, combined with other payment requests already linked to the same approval, is higher than the approved spend — please enter a justification before submitting.';
      return;
    }

    // Duplicate-submission guard — see DUPLICATE_SUBMIT_WINDOW_MS comment.
    // Looks for another not-Rejected Payment Request from THIS requester,
    // same Payment Type, same Vendor, and same Amount, filed within the
    // last 10 minutes. Doesn't block it outright (a second genuine
    // payment to the same vendor for the same amount minutes apart is
    // real often enough — e.g. two separate invoices that happen to
    // match) — just makes the requester confirm, with the matching
    // request's own ID shown so they can go check it first instead.
    const user = MVOA.getUser();
    const possibleDuplicate = requestsCache.find(r =>
      r.RequestType === 'PaymentRequest' && r.RequestedBy === user.name &&
      r.Category === paymentType && r.Vendor === vendor && (Number(r.Amount) || 0) === amount &&
      r.Status !== 'Rejected' && r.RequestedDate &&
      (Date.now() - new Date(r.RequestedDate).getTime()) < DUPLICATE_SUBMIT_WINDOW_MS);
    if (possibleDuplicate) {
      const proceed = confirm(`You already submitted a very similar Payment Request — ${formatAmount(possibleDuplicate.Amount)} to ${possibleDuplicate.Vendor || '(no vendor)'} for ${paymentType}, ${formatDate(possibleDuplicate.RequestedDate)} (${possibleDuplicate.RequestID}). Submit this one anyway?`);
      if (!proceed) {
        errEl.textContent = `Submission cancelled — matches ${possibleDuplicate.RequestID}, which you filed a few minutes ago.`;
        return;
      }
    }

    setBtnBusy(submitBtn, 'Submitting…');

    const existingIds = requestsCache.map(r => r.RequestID);
    // ATP ("Approval To Pay") — distinct from spend approvals' ATS prefix,
    // so an ID quoted on a document unambiguously says which kind of
    // approval it is. Both draw from the same requestsCache id pool;
    // MVOA.nextId only matches its own prefix so this doesn't collide
    // with — or renumber — existing legacy "FIN-####" rows.
    const requestId = MVOA.nextId('ATP', existingIds);
    const now = new Date().toISOString();

    const attachmentUrls = ['', '', '', ''];
    if (paymentPendingAttachments.length) {
      for (let i = 0; i < Math.min(paymentPendingAttachments.length, 4); i++) {
        const att = paymentPendingAttachments[i];
        try {
          attachmentUrls[i] = await MVOA.uploadPhotoToDrive(att.file, `${requestId}_att${i+1}_${att.name}`);
        } catch (e) {
          errEl.textContent = `Attachment ${i+1} upload failed: ${e.message}`;
          clearBtnBusy(submitBtn, 'Submit Payment Request');
          return;
        }
      }
    }

    // If FM is the only thing this PaymentType requires, auto-approving
    // it above (see below) means there's genuinely nothing left pending
    // — settle straight to Approved. No current Payment Type is FM-only,
    // but this keeps the logic correct if one ever is. TreasurerRequired
    // is included here (27-Aug-2026) now that Treasurer is a real
    // pre-approval gate — otherwise a request could wrongly settle to
    // Approved while Treasurer sign-off was still outstanding.
    const onlyFmRequired = rule.FMRequired === 'Yes' && ['OpsHeadRequired', 'SecretaryRequired', 'PresidentRequired', 'TreasurerRequired'].every(c => rule[c] !== 'Yes');
    const initialStatus = (paymentHasNoApprovalStages(paymentType) || onlyFmRequired) ? 'Approved' : 'PendingApproval';
    const row = {
      RequestID: requestId, RuleID: '', Category: paymentType, BudgetStatus: '',
      Amount: amount, Vendor: vendor, Description: desc, RequestedBy: user.name, RequestedDate: now,
      RequestType: 'PaymentRequest', AttachmentURL_1: attachmentUrls[0], AttachmentURL_2: attachmentUrls[1],
      AttachmentURL_3: attachmentUrls[2], AttachmentURL_4: attachmentUrls[3], RequiredDocsSnapshot: docs.join(' + '),
      Status: initialStatus, QuorumRequired: '', ECApprovalCount: 0,
      ClosedDate: '', ClosedBy: '', PaymentStatus: 'Unpaid', PaymentDate: '', PaymentRef: '',
      NotifiedAt: '', ReminderSentAt: '', DisbursementStage: '', ExpenseTab: '', ExpenseRow: '',
      StageEnteredAt: now, StageOpenedAt: '', PettyCashType: '', ContractID: selectedContractId,
      LinkedSpendRequestID: selectedLinkedSpendRequestId, OverageJustification: overageJustification
    };

    try {
      await MVOA.sheetsAppend(TAB_REQUESTS, objToRow(REQUEST_COLS, row));
    } catch (e) {
      errEl.textContent = 'Could not save request: ' + e.message;
      clearBtnBusy(submitBtn, 'Submit Payment Request');
      return;
    }
    // Audit logging is best-effort and deliberately kept OUT of the try/catch
    // below — the request row itself is already safely saved at this point.
    // Same fix as doSubmitRequest above (root-caused 31-Aug-2026): a
    // transient Audit Log write failure here must never be reported as
    // "Could not save request" (it wasn't) and must never skip the
    // auto-approval/render logic below that shows the requester their new
    // Payment Request.
    try {
      await MVOA.logAudit({ module: 'Finance', requestId, eventType: 'Payment Request Submitted', comment: `${paymentType} — ${formatAmount(amount)}`, statusAfter: initialStatus });
    } catch (e) { /* best-effort — the request itself is already safely saved either way */ }
    try {
      // FM Verification (Receipt/Service Verification) isn't a separate
      // approval-queue hop requiring someone to log in and click Approve
      // — per Governance Note 3, it's satisfied by the photographic/
      // document evidence itself. Bug found in testing: this was
      // wrongly modeled as its own stage needing a distinct FM-role
      // click, so a request could sit at "Awaiting FM Verification"
      // forever even with the attachment already provided (even when
      // the submitter WAS the FM). Auto-approving it here — crediting
      // whoever submitted, since providing the evidence IS the
      // verification act — means the chain moves straight to Secretary
      // next, while still leaving a real entry in the trail showing
      // who verified and when.
      let fmRow = null;
      if (rule.FMRequired === 'Yes') {
        fmRow = {
          ApprovalID: await nextApprovalId(), RequestID: requestId, ApproverName: user.name, ApproverRole: user.role || '',
          Stage: 'FM', Decision: 'Approved', Comment: 'Verified via attachment at submission', Timestamp: now
        };
        await MVOA.sheetsAppend(TAB_APPROVALS, objToRow(APPROVAL_COLS, fmRow));
      }

      // Same principle, generalized to the remaining stages: if the
      // submitter's own role matches a LATER required stage too (e.g. an
      // Operations Head submitting a payment type that also requires
      // OpsHead sign-off), don't make them separately log an Approve
      // click on their own submission for that stage either — same
      // rationale as the Spend Approval fix in doSubmitRequest. Stops at
      // the first required stage the submitter's role does NOT satisfy;
      // that one still needs someone else for real. Unlike FM (always
      // auto-approved, see above — providing the evidence IS the
      // verification act), these need a genuine role match: a Secretary
      // submitting does not satisfy Operations Head's Technical
      // Acceptance, for instance.
      const person = rolesCache.find(p => p.Name === user.name) || { Name: user.name, Role: user.role };
      const remainingAutoApprovals = [];
      // 'Treasurer' added 27-Aug-2026, now that it's a real pre-approval
      // stage again (see PAYMENT_PRE_APPROVAL_STAGES) — a Treasurer
      // submitting a payment type that also requires Treasurer sign-off
      // shouldn't have to separately approve their own submission here
      // either, same as the other roles below.
      for (const key of ['OpsHead', 'Secretary', 'President', 'Treasurer']) {
        if (rule[PAYMENT_STAGE_REQUIRED_COL[key]] !== 'Yes') continue; // not required for this payment type at all
        if (!roleMatchesToken(person, PAYMENT_STAGE_ROLE_TOKEN[key])) break; // needs someone else — stop here
        remainingAutoApprovals.push({
          ApprovalID: await nextApprovalId(), RequestID: requestId, ApproverName: user.name, ApproverRole: user.role || '',
          Stage: key, Decision: 'Approved', Comment: 'Auto-approved — submitter already holds this role', Timestamp: now
        });
      }
      if (remainingAutoApprovals.length) {
        for (const a of remainingAutoApprovals) await MVOA.sheetsAppend(TAB_APPROVALS, objToRow(APPROVAL_COLS, a));
        await loadAll(true);
        const freshRow = requestsCache.find(r => r.RequestID === requestId);
        if (freshRow) {
          const allNewApprovals = (fmRow ? [fmRow] : []).concat(remainingAutoApprovals);
          const state = computePaymentRequestState(freshRow, allNewApprovals);
          const now2 = new Date().toISOString();
          const updated = state.fullyApproved
            ? Object.assign({}, freshRow, { Status: 'Approved', StageEnteredAt: now2, StageOpenedAt: '' })
            : Object.assign({}, freshRow, { StageEnteredAt: now2, StageOpenedAt: '' });
          await MVOA.sheetsUpdateRow(TAB_REQUESTS, freshRow.rowNumber, objToRow(REQUEST_COLS, updated));
        }
      }
    } catch (e) {
      errEl.textContent = 'Could not save request: ' + e.message;
      clearBtnBusy(submitBtn, 'Submit Payment Request');
      return;
    }

    paymentPendingAttachments = [];
    selectedContractId = '';
    selectedLinkedSpendRequestId = '';
    paymentIsGoodsProcurement = false;
    await loadAll(true);
    currentView = 'mine';
    render(container);
  }

  // ───────────────────────────────────────────────────────────
  // SUBMIT — new request form
  // ───────────────────────────────────────────────────────────
  function renderSubmitForm(body, container) {
    const categories = selectableCategories();
    body.innerHTML = `
      <div class="card" style="max-width:560px;margin:0;">
        <label>Category
          <select id="fin-category">
            <option value="">— Select —</option>
            ${categories.map(c => `<option value="${escapeHtml(c)}">${escapeHtml(c)}</option>`).join('')}
          </select>
        </label>
        <div id="fin-budget-status-wrap"></div>
        <div id="fin-pettycash-type-wrap"></div>
        <label>Amount (₹)
          <input id="fin-amount" type="number" min="0" step="1" placeholder="0" style="-moz-appearance:textfield;" onwheel="this.blur()">
          <style>#fin-amount::-webkit-outer-spin-button, #fin-amount::-webkit-inner-spin-button { -webkit-appearance: none; margin: 0; }</style>
        </label>
        <label>Vendor / Payee
          <input id="fin-vendor" type="text" placeholder="e.g. ABC Electricals">
        </label>
        <label>Description
          <textarea id="fin-desc" rows="2" placeholder="What is this expense for?"></textarea>
        </label>
        <div id="fin-rule-preview"></div>
        <div id="fin-ec-note-wrap" class="hidden" style="margin-top:12px;">
          <p class="muted" style="margin:0 0 6px;font-weight:600;">📋 EC Approval Note (required)</p>
          <p class="muted" style="margin:0 0 6px;font-size:0.85rem;">This category needs EC approval — attach the signed/minuted EC approval note instead of routing this to each EC member individually.</p>
          <div id="fin-ec-note-chips"></div>
          <div id="fin-ec-note-btns" style="display:flex;gap:8px;flex-wrap:wrap;margin-top:6px;"></div>
        </div>
        <div id="fin-pr-toggle-wrap"></div>
        <div id="fin-pr-fields-wrap"></div>
        <div id="fin-cs-toggle-wrap"></div>
        <div id="fin-cs-fields-wrap"></div>
        <div style="margin-top:12px;">
          <p class="muted" id="fin-attachments-label" style="margin:0 0 6px;">Attachments</p>
          <div id="fin-attachment-chips"></div>
          <div id="fin-attachment-btns" style="display:flex;gap:8px;flex-wrap:wrap;margin-top:6px;"></div>
        </div>
        <button id="fin-submit-btn" class="btn-primary">Submit Request</button>
        <p class="error-text" id="fin-form-error"></p>
        <p class="muted" id="fin-form-saved-msg"></p>
      </div>
    `;
    pendingAttachments = [];
    pendingEcNote = [];
    renderDocAttachmentPicker(body, '#fin-attachment-chips', '#fin-attachment-btns', pendingAttachments, [], 4);

    const catEl = body.querySelector('#fin-category');
    const amtEl = body.querySelector('#fin-amount');
    const bsWrap = body.querySelector('#fin-budget-status-wrap');
    const pcTypeWrap = body.querySelector('#fin-pettycash-type-wrap');

    function refreshPettyCashTypeSelector() {
      if (catEl.value !== 'Petty Cash') {
        pcTypeWrap.innerHTML = '';
        pettyCashType = 'Expense';
        return;
      }
      // Replenishment moved to "New Payment Request" — it's purely a
      // payment-release workflow (Secretary → Treasurer → Payments tab),
      // not a spend-approval one, so it doesn't belong on this form
      // anymore. This form now only ever logs an Expense against the
      // float; pettyCashType is kept (rather than removed outright) only
      // for the doSubmitRequest code path further down that still reads
      // it, and for backward compatibility with the FinanceRequests rows
      // already submitted the old way.
      pettyCashType = 'Expense';
      const balance = computeFloatBalance();
      const inFlight = inFlightReplenishment();
      // One-time setup reminder — shown only until the very first Petty
      // Cash request of any kind has been logged. The live float
      // calculation assumes a fresh ₹15,000 float with nothing spent yet;
      // if the real physical balance on go-live day is already lower, that
      // gap needs a one-off "opening adjustment" Expense entry first, or
      // every balance shown afterwards will be wrong by that amount.
      const isFirstEverPettyCashUse = !requestsCache.some(r => r.Category === 'Petty Cash');
      pcTypeWrap.innerHTML = `
        ${isFirstEverPettyCashUse ? `
          <div class="mvoa-list-item" style="margin:6px 0;background:#fff8e1;">
            <p style="margin:0;font-weight:600;">⚙️ First-time setup</p>
            <p class="muted" style="margin:4px 0 0;">This assumes the float starts at a fresh ₹15,000. If the real physical balance right now is already lower, log a one-off Expense entry first for the gap (e.g. "Opening balance adjustment — pre-app float usage") before relying on the balance below.</p>
          </div>` : ''}
        <div class="mvoa-list-item" style="margin:6px 0;">
          <p style="margin:0 0 6px;font-weight:600;">Float Balance: <span style="color:${balance < PETTY_CASH_OPERATIONAL_MIN ? '#b3261e' : 'green'};">${formatAmount(balance)}</span> of ${formatAmount(PETTY_CASH_FLOAT_TARGET)}</p>
          ${balance < PETTY_CASH_OPERATIONAL_MIN && !inFlight ? `<p class="error-text" style="margin:0 0 6px;">⚠️ Below the ₹${PETTY_CASH_OPERATIONAL_MIN.toLocaleString('en-IN')} operational minimum — submit a Replenishment via <strong>💵 New Payment Request</strong> (Payment Type: "${PETTY_CASH_REPLENISHMENT_PAYMENT_TYPE}").</p>` : ''}
          ${inFlight ? `<p class="muted" style="margin:0 0 6px;">A Replenishment request (${formatAmount(inFlight.Amount)}) is already in progress via New Payment Request — no action needed here.</p>` : ''}
        </div>`;
    }

    function refreshBudgetStatusSelector() {
      const opts = budgetStatusOptionsFor(catEl.value);
      if (!opts) { bsWrap.innerHTML = ''; return; }
      bsWrap.innerHTML = `
        <label>Budget Status
          <select id="fin-budget-status">
            ${opts.map(o => `<option value="${o}">${o}</option>`).join('')}
          </select>
        </label>`;
      bsWrap.querySelector('#fin-budget-status').addEventListener('change', refreshRulePreview);
    }

    function currentBudgetStatus() {
      const sel = body.querySelector('#fin-budget-status');
      return sel ? sel.value : '';
    }

    // Combines the DoFA Matrix's own MinimumDocs requirement with the
    // Purchase Requisition's Procurement Method (if that's being filled
    // in-app) to arrive at one effective attachment minimum + label.
    function refreshAttachmentsLabel() {
      const category = catEl.value;
      const amount = Number(amtEl.value) || 0;
      const result = resolveRule(category, currentBudgetStatus(), amount, pettyCashType);
      const docs = result.rule ? requiredDocsList(result.rule) : [];
      // Same filtering as doSubmitRequest — a doc covered by the in-app
      // Purchase Requisition/Comparative Statement toggle isn't a real
      // attachment to name a button after.
      const docsNeedingUpload = (isJustificationOnly(docs) || isDocsConfirmationOnly(docs)) ? [] : docs.filter(d => {
        if (fillPrInApp && /purchase request/i.test(d)) return false;
        if (fillCsInApp && /comparative statement/i.test(d)) return false;
        return true;
      });
      const docsMin = Math.min(docsNeedingUpload.length, 4);
      const methodEl = body.querySelector('#fin-pr-method');
      const quoteMin = (fillPrInApp && methodEl) ? quotationCountFor(methodEl.value) : 0;
      const min = Math.max(docsMin, quoteMin);
      const label = body.querySelector('#fin-attachments-label');
      if (!label) return;
      if (quoteMin > docsMin) {
        label.textContent = `Attachments — attach ${quoteMin} quotation(s), one per vendor (${quoteMin} required)`;
      } else if (min > 0) {
        label.textContent = `Attachments — at least ${min} required`;
      } else {
        label.textContent = 'Attachments (optional — up to 4)';
      }
      // Named-button picker: quotation labels take priority when the
      // Purchase Requisition's Procurement Method calls for more of them
      // than the DoFA Matrix's own document list does.
      const docLabels = quoteMin > docsMin
        ? Array.from({ length: quoteMin }, (_, i) => `Quotation ${i + 1}`)
        : docsNeedingUpload;
      renderDocAttachmentPicker(body, '#fin-attachment-chips', '#fin-attachment-btns', pendingAttachments, docLabels, 4);
    }

    // ADDED Oct 2026 — shows/hides the dedicated EC Approval Note picker
    // (see requiresEcNote/ECApprovalNoteURL) based on whichever rule the
    // current category/amount/budget-status combination resolves to.
    // Pass null to hide it and clear any already-picked file — used by
    // every refreshRulePreview branch that doesn't have a real rule to
    // show (category cleared, amount blocked, no matching rule, or the
    // Petty-Cash "no Spend Approval needed" shortcut).
    function refreshEcNoteWrap(rule) {
      const wrap = body.querySelector('#fin-ec-note-wrap');
      if (!wrap) return;
      if (!requiresEcNote(rule)) {
        wrap.classList.add('hidden');
        pendingEcNote = [];
        return;
      }
      wrap.classList.remove('hidden');
      renderDocAttachmentPicker(body, '#fin-ec-note-chips', '#fin-ec-note-btns', pendingEcNote, ['EC Approval Note'], 1);
    }

    function refreshRulePreview() {
      body.querySelector('#fin-form-error').textContent = ''; // clear any stale error from a previous category/amount before showing the new preview
      const previewEl = body.querySelector('#fin-rule-preview');
      const category = catEl.value;
      const amount = Number(amtEl.value) || 0;
      if (!category) { previewEl.innerHTML = ''; refreshEcNoteWrap(null); return; }
      const result = resolveRule(category, currentBudgetStatus(), amount, pettyCashType);
      if (result.blocked) {
        previewEl.innerHTML = `<p class="error-text" style="margin-top:10px;">${escapeHtml(result.message)}</p>`;
        refreshEcNoteWrap(null);
        return;
      }
      if (!result.rule) {
        previewEl.innerHTML = `<p class="muted" style="margin-top:10px;">Enter an amount to see the required approvals for this category.</p>`;
        refreshEcNoteWrap(null);
        return;
      }
      const rule = result.rule;
      // Petty Cash Expense with no Administrative/Financial/EC/AGM
      // requirement at all (the ≤₹1,000 tier — see resolveRule/R03) has no
      // approval step for Spend Approval to add here; submitting it anyway
      // just creates a zero-value, auto-approved ATS record that still
      // needs its own separate linked Payment Request afterward — a
      // no-value-add extra step. Point the FM straight at the Payment
      // Request instead, which already supports submitting with no linked
      // Approval to Spend (see refreshSpendRequestPicker's "optional"
      // linking) — exactly the direct path this tier is meant to use.
      if (category === 'Petty Cash' && pettyCashType === 'Expense' &&
        parseApproverGroups(rule.AdministrativeApprover).length === 0 &&
        parseApproverGroups(rule.FinancialApprover).length === 0 &&
        rule.ECApprovalRequired !== 'Yes' && rule.ECApprovalRequired !== 'Ratification' &&
        rule.AGMApprovalRequired !== 'Yes') {
        previewEl.innerHTML = `
          <div class="mvoa-list-item" style="margin-top:10px;background:#fff8e1;">
            <p style="margin:0;font-weight:600;">This Petty Cash spend doesn't need Spend Approval.</p>
            <p class="muted" style="margin:6px 0 0;">At ${escapeHtml(formatAmount(amount))}, there's no Administrative/Financial approver required for Petty Cash — submit it directly as a Payment Request instead: <strong>💵 New Payment Request → ${escapeHtml(PETTY_CASH_PAYMENT_TYPE)}</strong> (no linked Approval to Spend needed).</p>
          </div>`;
        refreshEcNoteWrap(null);
        return;
      }
      const docs = requiredDocsList(rule);
      const budgetStatus = effectiveBudgetStatus(currentBudgetStatus(), rule);
      const fy = currentFY();
      const info = (budgetStatus === 'Budgeted' && category !== 'Petty Cash') ? budgetInfoFor(category, fy) : null;
      previewEl.innerHTML = `
        ${(budgetStatus === 'Budgeted' && category !== 'Petty Cash') ? (info ? `
          <div class="mvoa-list-item" style="margin-top:10px;background:${info.available - amount < 0 ? '#fbeaea' : 'var(--card-bg)'};">
            <p style="margin:0;font-weight:600;">Budget Available (FY ${escapeHtml(fy)}): <span style="color:${info.available - amount < 0 ? '#b3261e' : 'green'};">${formatAmount(info.available)}</span> of ${formatAmount(info.total)}</p>
            ${amount > 0 && info.available - amount < 0 ? `<p class="error-text" style="margin:4px 0 0;">⚠️ This request (${formatAmount(amount)}) would exceed the remaining budget for this category.</p>` : ''}
          </div>` : `
          <div class="mvoa-list-item" style="margin-top:10px;">
            <p class="muted" style="margin:0;">No budget line set up yet for "${escapeHtml(category)}" in FY ${escapeHtml(fy)}.</p>
          </div>`) : ''}
        ${category === 'Petty Cash' && pettyCashType === 'Expense' && amount > 0 && amount > computeFloatBalance() ? `
          <div class="mvoa-list-item" style="margin-top:10px;background:#fbeaea;">
            <p class="error-text" style="margin:0;">⚠️ This expense (${formatAmount(amount)}) exceeds the current float balance (${formatAmount(computeFloatBalance())}).</p>
          </div>` : ''}
        <div class="mvoa-list-item" style="margin-top:10px;">
          <p style="margin:0 0 6px;font-weight:600;">This request will need:</p>
          <p class="muted" style="margin:2px 0;">Administrative approval: ${escapeHtml(rule.AdministrativeApprover || '—')}</p>
          <p class="muted" style="margin:2px 0;">Financial approval: ${escapeHtml(rule.FinancialApprover || '—')}</p>
          ${requiresEcNote(rule)
            ? `<p class="muted" style="margin:2px 0;">EC ${rule.ECApprovalRequired === 'Ratification' ? 'ratification' : 'approval'} — attach the EC Approval Note below (no live EC vote needed in-app)</p>` : ''}
          ${rule.AGMApprovalRequired === 'Yes' ? `<p class="muted" style="margin:2px 0;">AGM approval required</p>` : ''}
          ${docs.length ? `<p class="muted" style="margin:6px 0 0;">Minimum documents: ${docs.map(escapeHtml).join(', ')}${isJustificationOnly(docs) ? ' — write it in the Description field above, no attachment needed.' : isDocsConfirmationOnly(docs) ? ' — confirm with the checkbox below, no attachment needed.' : ' — please attach at least ' + Math.min(docs.length, 4) + ' file(s) below, or fill the Purchase Requisition in-app if offered.'}</p>` : ''}
          ${isDocsConfirmationOnly(docs) ? `
            <label style="display:flex;align-items:center;gap:8px;margin-top:8px;">
              <input type="checkbox" id="fin-pc-docs-confirmed">
              ✅ Original documents submitted to Accountant
            </label>` : ''}
        </div>`;
      refreshAttachmentsLabel();
      refreshEcNoteWrap(rule);

      // Purchase Requisition (FIN-F-004) — offered as a fillable in-app
      // form wherever the DoFA Matrix calls for a "Purchase Request" as
      // part of the minimum documentation, instead of requiring an upload.
      const prToggleWrap = body.querySelector('#fin-pr-toggle-wrap');
      const needsPR = docs.some(d => /purchase request/i.test(d));
      if (needsPR) {
        prToggleWrap.innerHTML = `
          <label style="display:flex;align-items:center;gap:8px;margin-top:10px;">
            <input type="checkbox" id="fin-pr-fill-toggle" ${fillPrInApp ? 'checked' : ''}>
            📝 Fill the Purchase Requisition in-app instead of uploading FIN-F-004
          </label>`;
        prToggleWrap.querySelector('#fin-pr-fill-toggle').addEventListener('change', (e) => {
          fillPrInApp = e.target.checked;
          renderPrFields();
        });
      } else {
        prToggleWrap.innerHTML = '';
        fillPrInApp = false;
      }
      renderPrFields();

      // Comparative Statement (FIN-F-001) — offered the same way, wherever
      // the Matrix calls for one. This is my best reconstruction of the
      // form's fields (up to 3 vendor quotes + a recommendation) — if it's
      // missing something from the real FIN-F-001, let me know and I'll add it.
      const csToggleWrap = body.querySelector('#fin-cs-toggle-wrap');
      const needsCS = docs.some(d => /comparative statement/i.test(d));
      if (needsCS) {
        csToggleWrap.innerHTML = `
          <label style="display:flex;align-items:center;gap:8px;margin-top:10px;">
            <input type="checkbox" id="fin-cs-fill-toggle" ${fillCsInApp ? 'checked' : ''}>
            📝 Fill the Comparative Statement in-app instead of uploading FIN-F-001
          </label>`;
        csToggleWrap.querySelector('#fin-cs-fill-toggle').addEventListener('change', (e) => {
          fillCsInApp = e.target.checked;
          renderCsFields();
        });
      } else {
        csToggleWrap.innerHTML = '';
        fillCsInApp = false;
      }
      renderCsFields();
    }

    function renderCsFields() {
      const wrap = body.querySelector('#fin-cs-fields-wrap');
      if (!fillCsInApp) { wrap.innerHTML = ''; return; }
      // Field set matches the real FIN-F-001 Vendor Comparison table
      // column-for-column (verified against the actual document).
      const vendorBlock = (n) => `
        <p style="margin:10px 0 4px;font-weight:600;">Vendor ${n}${n === 1 ? '' : ' (optional)'}</p>
        <label>Vendor Name <input id="fin-cs-v${n}-name" type="text"></label>
        <label>Quoted Amount (₹) <input id="fin-cs-v${n}-amount" type="number" min="0"></label>
        <label>Delivery Period <input id="fin-cs-v${n}-delivery" type="text" placeholder="e.g. 7 days"></label>
        <label>Warranty <input id="fin-cs-v${n}-warranty" type="text" placeholder="e.g. 1 year"></label>
        <label>Technical Compliance
          <select id="fin-cs-v${n}-techcompliance">
            <option value="">—</option>
            <option value="Yes">Yes</option>
            <option value="No">No</option>
          </select>
        </label>
        <label>Previous Performance
          <select id="fin-cs-v${n}-prevperf">
            <option value="">—</option>
            <option value="Excellent">Excellent</option>
            <option value="Good">Good</option>
            <option value="Fair">Fair</option>
            <option value="Poor">Poor</option>
          </select>
        </label>
        <label>Payment Terms <input id="fin-cs-v${n}-paymentterms" type="text"></label>
        <label>Overall Assessment <textarea id="fin-cs-v${n}-assessment" rows="2"></textarea></label>`;
      wrap.innerHTML = `
        <div class="mvoa-list-item" style="margin-top:10px;">
          <p style="margin:0 0 8px;font-weight:600;">Comparative Statement details</p>
          <p class="muted" style="margin:0 0 8px;">Enter at least 2 vendor quotes to compare, and which one you're recommending.</p>
          ${vendorBlock(1)}
          ${vendorBlock(2)}
          ${vendorBlock(3)}
          <label style="margin-top:10px;">Recommended Vendor
            <select id="fin-cs-recommended"></select>
          </label>
          <label>Reason for Recommendation <textarea id="fin-cs-reason" rows="2" placeholder="e.g. Lowest cost meeting spec, best warranty, past reliability…"></textarea></label>
        </div>`;
      const refreshRecommendedOptions = () => {
        const sel = wrap.querySelector('#fin-cs-recommended');
        const names = [1, 2, 3].map(n => wrap.querySelector(`#fin-cs-v${n}-name`).value.trim()).filter(Boolean);
        const current = sel.value;
        sel.innerHTML = names.length
          ? names.map(n => `<option value="${escapeHtml(n)}" ${n === current ? 'selected' : ''}>${escapeHtml(n)}</option>`).join('')
          : '<option value="">— enter vendor names above first —</option>';
      };
      [1, 2, 3].forEach(n => wrap.querySelector(`#fin-cs-v${n}-name`).addEventListener('input', refreshRecommendedOptions));
      refreshRecommendedOptions();
    }

    function renderPrFields() {
      const wrap = body.querySelector('#fin-pr-fields-wrap');
      if (!fillPrInApp) { wrap.innerHTML = ''; return; }
      wrap.innerHTML = `
        <div class="mvoa-list-item" style="margin-top:10px;">
          <p style="margin:0 0 8px;font-weight:600;">Purchase Requisition details</p>
          <label>Asset / Facility <input id="fin-pr-asset" type="text"></label>
          <label>Location <input id="fin-pr-location" type="text"></label>
          <label>Quantity <input id="fin-pr-qty" type="number" min="1" value="1"></label>
          <label>Reason / Justification
            <select id="fin-pr-reason">
              <option value="Breakdown">Breakdown</option>
              <option value="Preventive Maintenance">Preventive Maintenance</option>
              <option value="Safety">Safety</option>
              <option value="Statutory Compliance">Statutory Compliance</option>
              <option value="Upgrade">Upgrade</option>
              <option value="Wear and Tear">Wear and Tear</option>
              <option value="Other">Other (specify below)</option>
            </select>
          </label>
          <label id="fin-pr-reason-other-wrap" class="hidden">Specify reason <input id="fin-pr-reason-other" type="text"></label>
          <label>Current Condition <textarea id="fin-pr-condition" rows="2"></textarea></label>
          <label>Risk if Work is Deferred <input id="fin-pr-risk" type="text" placeholder="e.g. Safety Risk, Service Interruption…"></label>
          <label>Suggested Vendor / Source (optional) <input id="fin-pr-vendor-suggestion" type="text"></label>
          <label>Urgency
            <select id="fin-pr-urgency">
              <option value="Routine">Routine</option>
              <option value="Urgent">Urgent</option>
              <option value="Emergency">Emergency</option>
            </select>
          </label>
          <label>Procurement Method
            <select id="fin-pr-method">
              <option value="One Quotation">One Quotation</option>
              <option value="Two Quotations">Two Quotations</option>
              <option value="Three Quotations">Three Quotations</option>
              <option value="Rate Contract">Rate Contract</option>
              <option value="Proprietary Item">Proprietary Item</option>
              <option value="Emergency Procurement">Emergency Procurement</option>
            </select>
          </label>
          <label>Expected Completion (days) <input id="fin-pr-days" type="number" min="0"></label>
        </div>`;
      const reasonSel = wrap.querySelector('#fin-pr-reason');
      const otherWrap = wrap.querySelector('#fin-pr-reason-other-wrap');
      reasonSel.addEventListener('change', () => otherWrap.classList.toggle('hidden', reasonSel.value !== 'Other'));
      wrap.querySelector('#fin-pr-method').addEventListener('change', refreshAttachmentsLabel);
      refreshAttachmentsLabel();
    }

    catEl.addEventListener('change', () => { refreshBudgetStatusSelector(); refreshPettyCashTypeSelector(); refreshRulePreview(); });
    amtEl.addEventListener('input', refreshRulePreview);
    refreshBudgetStatusSelector();
    refreshPettyCashTypeSelector();
    fillPrInApp = false;
    fillCsInApp = false;
    pettyCashType = 'Expense';

    body.querySelector('#fin-submit-btn').addEventListener('click', () => submitRequest(body, container));
  }

  function renderAttachmentChips(scope, chipsSelector, btnsSelector, attachments, maxCount) {
    const chipsEl = scope.querySelector(chipsSelector);
    const btnsEl = scope.querySelector(btnsSelector);
    if (!chipsEl || !btnsEl) return;
    chipsEl.innerHTML = attachments.map((a, i) => `
      <div class="mvoa-row" style="margin-bottom:4px;">
        <span>${a.isPhoto ? '📷' : '📄'} ${escapeHtml(a.name)} <span class="muted">(${formatKB(a.compressedSizeBytes)})</span></span>
        <button class="btn-secondary fin-att-remove" data-idx="${i}" style="padding:4px 10px;margin:0;">✕</button>
      </div>
    `).join('');
    chipsEl.querySelectorAll('.fin-att-remove').forEach(btn => {
      btn.addEventListener('click', () => {
        attachments.splice(parseInt(btn.dataset.idx), 1);
        renderAttachmentChips(scope, chipsSelector, btnsSelector, attachments, maxCount);
      });
    });
    if (attachments.length < maxCount) {
      btnsEl.innerHTML = `
        <button class="btn-secondary fin-att-photo-pick">📷 Add Photo</button>
        <button class="btn-secondary fin-att-doc-pick">📄 Add Document</button>
      `;
      btnsEl.querySelector('.fin-att-photo-pick').addEventListener('click', async () => {
        const a = await MVOA.pickAttachment({ photoOnly: true, useCamera: true });
        if (a) { attachments.push(a); renderAttachmentChips(scope, chipsSelector, btnsSelector, attachments, maxCount); }
      });
      btnsEl.querySelector('.fin-att-doc-pick').addEventListener('click', async () => {
        const a = await MVOA.pickAttachment({ photoOnly: false, useCamera: false });
        if (a) { attachments.push(a); renderAttachmentChips(scope, chipsSelector, btnsSelector, attachments, maxCount); }
      });
    } else {
      btnsEl.innerHTML = `<p class="muted" style="margin:0;">Maximum ${maxCount} attachments reached.</p>`;
    }
  }

  // Named-document attachment picker — each required document gets its
  // own button (e.g. "📎 Add Vendor Invoice") instead of generic
  // "Add Photo"/"Add Document", so it's clear exactly what each upload is
  // for. One button covers both a camera photo and a file — pickAttachment
  // itself decides how the device offers those options; there's no
  // separate photo-only path here since a named document could reasonably
  // be provided as either. "➕ Add Additional" covers anything beyond the
  // named list (only shown while there's still room under maxCount).
  // Used by both New Request (Schedule A/B/C) and New Payment Request
  // (Schedule D) now that both know their exact required document names.
  function renderDocAttachmentPicker(scope, chipsSelector, btnsSelector, attachments, docLabels, maxCount) {
    const chipsEl = scope.querySelector(chipsSelector);
    const btnsEl = scope.querySelector(btnsSelector);
    if (!chipsEl || !btnsEl) return;
    chipsEl.innerHTML = attachments.map((a, i) => `
      <div class="mvoa-row" style="margin-bottom:4px;">
        <span>${a.isPhoto ? '📷' : '📄'} <strong>${escapeHtml(a.docLabel || 'Additional')}:</strong> ${escapeHtml(a.name)} <span class="muted">(${formatKB(a.compressedSizeBytes)})</span></span>
        <button class="btn-secondary fin-att-remove" data-idx="${i}" style="padding:4px 10px;margin:0;">✕</button>
      </div>
    `).join('');
    chipsEl.querySelectorAll('.fin-att-remove').forEach(btn => {
      btn.addEventListener('click', () => {
        attachments.splice(parseInt(btn.dataset.idx), 1);
        renderDocAttachmentPicker(scope, chipsSelector, btnsSelector, attachments, docLabels, maxCount);
      });
    });
    const filledLabels = new Set(attachments.map(a => a.docLabel).filter(Boolean));
    const remainingNamed = (docLabels || []).filter(l => l && l.trim() !== '-' && !filledLabels.has(l));
    const roomLeft = maxCount - attachments.length;
    if (roomLeft <= 0) {
      btnsEl.innerHTML = `<p class="muted" style="margin:0;">Maximum ${maxCount} attachments reached.</p>`;
      return;
    }
    const namedToShow = remainingNamed.slice(0, roomLeft);
    // Bug found in testing: pickAttachment({photoOnly:false, useCamera:
    // false}) does NOT automatically offer both camera and file, as
    // assumed — it goes straight to a document/file browser with no
    // camera option. Fixed by giving each named document its own
    // explicit Camera / File pair instead of one ambiguous button.
    const pickFor = async (label, useCamera) => {
      const a = await MVOA.pickAttachment({ photoOnly: useCamera, useCamera });
      if (a) {
        a.docLabel = label || '';
        attachments.push(a);
        renderDocAttachmentPicker(scope, chipsSelector, btnsSelector, attachments, docLabels, maxCount);
      }
    };
    const pickerRow = (label) => `
      <div class="mvoa-row" style="gap:6px;flex-wrap:wrap;align-items:center;margin-bottom:4px;">
        <span style="min-width:120px;">${label ? escapeHtml(label) : '➕ Additional'}:</span>
        <button class="btn-secondary fin-att-named-pick" data-label="${escapeHtml(label || '')}" data-mode="camera" style="padding:6px 10px;margin:0;">📷 Camera</button>
        <button class="btn-secondary fin-att-named-pick" data-label="${escapeHtml(label || '')}" data-mode="file" style="padding:6px 10px;margin:0;">📄 File</button>
      </div>`;
    // Room for something beyond the named list, or there's no named list
    // at all (e.g. Salaries, whose doc is "-")
    const canAddMore = roomLeft > namedToShow.length || namedToShow.length === 0;
    btnsEl.innerHTML = namedToShow.map(pickerRow).join('') + (canAddMore ? pickerRow(null) : '');
    btnsEl.querySelectorAll('.fin-att-named-pick').forEach(btn => {
      btn.addEventListener('click', () => pickFor(btn.dataset.label, btn.dataset.mode === 'camera'));
    });
  }

  let isSubmitting = false;
  async function submitRequest(body, container) {
    if (isSubmitting) return;
    isSubmitting = true;
    try { await doSubmitRequest(body, container); }
    finally { isSubmitting = false; }
  }

  async function doSubmitRequest(body, container) {
    const submitBtn = body.querySelector('#fin-submit-btn');
    const errEl = body.querySelector('#fin-form-error');
    const savedEl = body.querySelector('#fin-form-saved-msg');
    errEl.textContent = ''; savedEl.textContent = '';

    const category = body.querySelector('#fin-category').value;
    const budgetStatusSel = body.querySelector('#fin-budget-status');
    const budgetStatus = budgetStatusSel ? budgetStatusSel.value : '';
    const amount = Number(body.querySelector('#fin-amount').value) || 0;
    const vendor = body.querySelector('#fin-vendor').value.trim();
    const desc = body.querySelector('#fin-desc').value.trim();

    if (!category) { errEl.textContent = 'Please select a category.'; return; }
    if (amount <= 0) { errEl.textContent = 'Please enter an amount greater than zero.'; return; }
    // Vendor/Payee was previously optional in the UI but not actually
    // enforced, so a request could be submitted with it blank — required
    // for every category except Petty Cash Replenishment, which has no
    // vendor (it's an internal top-up of the float, not a payment to
    // anyone).
    const isReplenishment = category === 'Petty Cash' && pettyCashType === 'Replenishment';
    if (!vendor && !isReplenishment) { errEl.textContent = 'Please enter a Vendor / Payee.'; return; }
    if (isReplenishment) {
      const inFlight = inFlightReplenishment();
      if (inFlight) {
        errEl.textContent = `A Replenishment request (${formatAmount(inFlight.Amount)}, submitted ${formatDate(inFlight.RequestedDate)}) is already in progress — please wait for it to be fully paid out before submitting another.`;
        return;
      }
    }

    const result = resolveRule(category, budgetStatus, amount, pettyCashType);
    if (result.blocked) { errEl.textContent = result.message; return; }
    if (!result.rule) { errEl.textContent = 'No approval rule matches this category/amount combination — contact your Developer.'; return; }
    const rule = result.rule;
    // Same "no approval stages" tier refreshRulePreview already warns
    // about above the form — enforced here too in case that guidance was
    // missed, so this no-value-add zero-stage ATS record can't actually
    // be created. See that comment for the full reasoning.
    if (category === 'Petty Cash' && pettyCashType === 'Expense' &&
      parseApproverGroups(rule.AdministrativeApprover).length === 0 &&
      parseApproverGroups(rule.FinancialApprover).length === 0 &&
      rule.ECApprovalRequired !== 'Yes' && rule.ECApprovalRequired !== 'Ratification' &&
      rule.AGMApprovalRequired !== 'Yes') {
      errEl.textContent = `Petty Cash spends of ${formatAmount(amount)} don't need Spend Approval — submit this directly as a Payment Request instead (💵 New Payment Request → "${PETTY_CASH_PAYMENT_TYPE}"), no Approval to Spend needed.`;
      return;
    }
    // See effectiveBudgetStatus's comment — a single-tier category (no
    // Budgeted/Unbudgeted selector shown) must still be saved as
    // 'Budgeted' by default, or its FinanceBudgets line never accrues
    // any Consumed amount at all.
    const savedBudgetStatus = effectiveBudgetStatus(budgetStatus, rule);
    const docs = requiredDocsList(rule);
    const justificationOnly = isJustificationOnly(docs);
    const docsConfirmationOnly = isDocsConfirmationOnly(docs);
    if (docsConfirmationOnly) {
      const confirmBox = body.querySelector('#fin-pc-docs-confirmed');
      if (!confirmBox || !confirmBox.checked) {
        errEl.textContent = 'Please confirm that the original documents have been submitted to the Accountant.';
        return;
      }
    }
    // If the Purchase Requisition is being filled in-app, it no longer needs
    // to be one of the uploaded attachments — the in-app fields below stand
    // in for FIN-F-004 directly. Same for a Justification-only requirement —
    // that's written straight into the Description field, no file needed.
    const docsNeedingUpload = (justificationOnly || docsConfirmationOnly) ? [] : docs.filter(d => {
      if (fillPrInApp && /purchase request/i.test(d)) return false;
      if (fillCsInApp && /comparative statement/i.test(d)) return false;
      return true;
    });
    const docsMinAttachments = Math.min(docsNeedingUpload.length, 4);
    // Procurement Method chosen on the Purchase Requisition carries its own
    // attachment requirement (N quotations) — take whichever minimum is
    // stricter.
    const prMethodVal = fillPrInApp ? (body.querySelector('#fin-pr-method') || {}).value : '';
    const quoteMinAttachments = quotationCountFor(prMethodVal);
    const minAttachments = Math.max(docsMinAttachments, quoteMinAttachments);
    if (justificationOnly && !desc) {
      errEl.textContent = `Please describe the reason in the Description field (this category's requirement — "${docs[0]}" — is written there, not attached as a file).`;
      return;
    }
    if (pendingAttachments.length < minAttachments) {
      errEl.textContent = quoteMinAttachments > docsMinAttachments
        ? `"${prMethodVal}" requires ${quoteMinAttachments} quotation attachment(s), one per vendor.`
        : `This category requires at least ${minAttachments} attachment(s): ${docsNeedingUpload.join(', ')}.`;
      return;
    }
    // ADDED Oct 2026 — see requiresEcNote's comment: this is what replaces
    // the old live EC-quorum stage for a category still flagged
    // ECApprovalRequired on the DoFA Matrix.
    if (requiresEcNote(rule) && !pendingEcNote.length) {
      errEl.textContent = 'This category needs EC approval — please attach the EC Approval Note.';
      return;
    }
    let prFields = {};
    if (fillPrInApp) {
      const val = id => (body.querySelector(id) || { value: '' }).value.trim();
      const reasonSel = val('#fin-pr-reason');
      prFields = {
        PR_AssetFacility: val('#fin-pr-asset'), PR_Location: val('#fin-pr-location'),
        PR_Quantity: val('#fin-pr-qty'),
        PR_ReasonJustification: reasonSel === 'Other' ? val('#fin-pr-reason-other') : reasonSel,
        PR_CurrentCondition: val('#fin-pr-condition'),
        PR_RiskIfDeferred: val('#fin-pr-risk'), PR_SuggestedVendor: val('#fin-pr-vendor-suggestion'),
        PR_Urgency: val('#fin-pr-urgency'), PR_ProcurementMethod: val('#fin-pr-method'),
        PR_ExpectedCompletionDays: val('#fin-pr-days')
      };
      if (!prFields.PR_AssetFacility || !prFields.PR_ReasonJustification) {
        errEl.textContent = 'Please fill in at least Asset/Facility and Reason/Justification on the Purchase Requisition.';
        return;
      }
    }
    let csFields = {};
    if (fillCsInApp) {
      const val = id => (body.querySelector(id) || { value: '' }).value.trim();
      const vendorFields = (n) => ({
        [`CS_Vendor${n}Name`]: val(`#fin-cs-v${n}-name`),
        [`CS_Vendor${n}Amount`]: val(`#fin-cs-v${n}-amount`),
        [`CS_Vendor${n}Delivery`]: val(`#fin-cs-v${n}-delivery`),
        [`CS_Vendor${n}Warranty`]: val(`#fin-cs-v${n}-warranty`),
        [`CS_Vendor${n}TechCompliance`]: val(`#fin-cs-v${n}-techcompliance`),
        [`CS_Vendor${n}PrevPerformance`]: val(`#fin-cs-v${n}-prevperf`),
        [`CS_Vendor${n}PaymentTerms`]: val(`#fin-cs-v${n}-paymentterms`),
        [`CS_Vendor${n}OverallAssessment`]: val(`#fin-cs-v${n}-assessment`)
      });
      csFields = Object.assign(
        vendorFields(1), vendorFields(2), vendorFields(3),
        { CS_RecommendedVendor: val('#fin-cs-recommended'), CS_RecommendationReason: val('#fin-cs-reason') }
      );
      const vendorCount = [1, 2, 3].filter(n => csFields[`CS_Vendor${n}Name`] && csFields[`CS_Vendor${n}Amount`]).length;
      if (vendorCount < 2) {
        errEl.textContent = 'Please enter at least 2 vendor quotes (name + amount) on the Comparative Statement.';
        return;
      }
      if (!csFields.CS_RecommendedVendor || !csFields.CS_RecommendationReason) {
        errEl.textContent = 'Please select a Recommended Vendor and give a Reason for Recommendation.';
        return;
      }
    }

    setBtnBusy(submitBtn, 'Submitting…');

    const user = MVOA.getUser();
    const existingIds = requestsCache.map(r => r.RequestID);
    // ATS ("Approval To Spend") — distinct from payment requests' ATP
    // prefix, so an ID quoted on a Work Order/AMC/agreement unambiguously
    // says which kind of approval it is. See the ATP comment in
    // doSubmitPaymentRequest for why this is safe against existing
    // legacy "FIN-####" rows.
    const requestId = MVOA.nextId('ATS', existingIds);
    const now = new Date().toISOString();

    const attachmentUrls = ['', '', '', ''];
    if (pendingAttachments.length) {
      for (let i = 0; i < Math.min(pendingAttachments.length, 4); i++) {
        const att = pendingAttachments[i];
        try {
          attachmentUrls[i] = await MVOA.uploadPhotoToDrive(att.file, `${requestId}_att${i+1}_${att.name}`);
        } catch (e) {
          errEl.textContent = `Attachment ${i+1} upload failed: ${e.message}`;
          clearBtnBusy(submitBtn, 'Submit Request');
          return;
        }
      }
    }
    // ADDED Oct 2026 — see requiresEcNote's comment. Uploaded to its own
    // dedicated slot (ECApprovalNoteURL), never into AttachmentURL_1-3 —
    // those are already spoken for by whatever MinimumDocs independently
    // requires.
    let ecApprovalNoteUrl = '';
    if (requiresEcNote(rule) && pendingEcNote.length) {
      try {
        ecApprovalNoteUrl = await MVOA.uploadPhotoToDrive(pendingEcNote[0].file, `${requestId}_ecnote_${pendingEcNote[0].name}`);
      } catch (e) {
        errEl.textContent = `EC Approval Note upload failed: ${e.message}`;
        clearBtnBusy(submitBtn, 'Submit Request');
        return;
      }
    }

    const requestType = category === 'Petty Cash' ? (pettyCashType === 'Replenishment' ? 'PettyCashReplenishment' : 'PettyCashExpense')
      : category === 'Emergency Expenditure' ? 'Emergency' : 'Standard';

    // A rule with no Administrative/Financial/AGM requirement at all (e.g.
    // Petty Cash Expense ≤₹1,000) has nothing left for anyone to click
    // "Approve" on — settle it as Approved immediately rather than leaving
    // it stuck at PendingApproval forever with no path forward. EC is
    // deliberately NOT part of this check anymore — see requiresEcNote's
    // comment: an EC-only requirement is already fully satisfied by the
    // attached note above, so a category needing EC approval alone (no
    // Administrative/Financial/AGM) now settles straight to Approved too,
    // same as one needing nothing at all.
    const hasNoApprovalStages = parseApproverGroups(rule.AdministrativeApprover).length === 0 &&
      parseApproverGroups(rule.FinancialApprover).length === 0 &&
      rule.AGMApprovalRequired !== 'Yes';
    const initialStatus = hasNoApprovalStages ? 'Approved' : 'PendingApproval';

    const row = Object.assign({
      RequestID: requestId, RuleID: rule.RuleID, Category: category, BudgetStatus: savedBudgetStatus,
      Amount: amount, Vendor: vendor, Description: desc, RequestedBy: user.name, RequestedDate: now,
      RequestType: requestType, AttachmentURL_1: attachmentUrls[0], AttachmentURL_2: attachmentUrls[1],
      AttachmentURL_3: attachmentUrls[2], AttachmentURL_4: attachmentUrls[3], RequiredDocsSnapshot: rule.MinimumDocs || '',
      Status: initialStatus, QuorumRequired: rule.QuorumOverride || '', ECApprovalCount: 0,
      ClosedDate: '', ClosedBy: '', PaymentStatus: 'Unpaid', PaymentDate: '', PaymentRef: '',
      NotifiedAt: '', ReminderSentAt: '',
      DisbursementStage: initialStatus === 'Approved' ? disbursementStageOnApproval(rule) : '', ExpenseTab: '', ExpenseRow: '',
      StageEnteredAt: now, StageOpenedAt: '', PettyCashType: category === 'Petty Cash' ? pettyCashType : '',
      ECApprovalNoteURL: ecApprovalNoteUrl
    }, prFields, csFields);

    try {
      await MVOA.sheetsAppend(TAB_REQUESTS, objToRow(REQUEST_COLS, row));
    } catch (e) {
      errEl.textContent = 'Could not save request: ' + e.message;
      clearBtnBusy(submitBtn, 'Submit Request');
      return;
    }
    // Audit logging is best-effort and deliberately kept OUT of the try/catch
    // above — the request row itself is already safely saved at this point,
    // so a transient failure writing to the Audit Log tab must never be
    // reported to the requester as "Could not save request" (which it
    // wasn't) and must never skip the loadAll()/render('mine') below that
    // shows them their new request. Root-caused 31-Aug-2026: a Secretary's
    // submission never appeared in their own My Requests or the Treasurer's
    // Approval Queue even though the row had genuinely saved to
    // FinanceRequests, because logAudit throwing here was previously inside
    // the same try block and short-circuited everything after it.
    try {
      await MVOA.logAudit({ module: 'Finance', requestId, eventType: 'Submitted', comment: `${category} — ${formatAmount(amount)}`, statusAfter: initialStatus });
    } catch (e) { /* best-effort — the request itself is already safely saved either way */ }

    // Bug found in testing: if the person submitting is ALSO the sole
    // required approver for the Administrative (and/or Financial) stage
    // — e.g. a Secretary raising a request whose matrix lists "Secretary"
    // as the Administrative approver, because the normal initiator
    // wasn't available to do it themselves — the request came back to
    // that SAME person as a fresh pending approval, asking them to
    // approve their own submission. That's a no-op click, not a genuine
    // second opinion, same rationale as the FM auto-approval below in
    // doSubmitPaymentRequest. Auto-credit the submitter for each LEADING
    // stage they single-handedly satisfy, stopping at the first stage
    // that still genuinely needs someone else (e.g. a "Secretary &
    // President" AND-group where only Secretary submitted — President
    // still has to approve for real). EC/AGM are never auto-approved
    // this way — those need a genuine quorum/vote, not one person's say.
    if (!hasNoApprovalStages) {
      const person = rolesCache.find(p => p.Name === user.name) || { Name: user.name, Role: user.role };
      const leadingStages = [
        { key: 'Administrative', groups: parseApproverGroups(rule.AdministrativeApprover) },
        { key: 'Financial', groups: parseApproverGroups(rule.FinancialApprover) }
      ];
      const autoApprovals = [];
      for (const s of leadingStages) {
        if (!s.groups.length) continue; // stage doesn't apply to this rule at all
        if (!s.groups.every(g => personMatchesAndGroup(person, g))) break; // needs someone else too — stop here
        autoApprovals.push({
          ApprovalID: await nextApprovalId(), RequestID: requestId, ApproverName: user.name, ApproverRole: user.role || '',
          Stage: s.key, Decision: 'Approved', Comment: 'Auto-approved — submitter already holds this role', Timestamp: now
        });
      }
      if (autoApprovals.length) {
        try {
          for (const a of autoApprovals) await MVOA.sheetsAppend(TAB_APPROVALS, objToRow(APPROVAL_COLS, a));
          await loadAll(true);
          const freshRow = requestsCache.find(r => r.RequestID === requestId);
          if (freshRow) {
            const state = computeRequestState(freshRow, autoApprovals);
            const now2 = new Date().toISOString();
            const updated = state.fullyApproved
              ? Object.assign({}, freshRow, { Status: 'Approved', ECApprovalCount: state.ecCount, StageEnteredAt: now2, StageOpenedAt: '', DisbursementStage: disbursementStageOnApproval(rule) })
              : Object.assign({}, freshRow, { StageEnteredAt: now2, StageOpenedAt: '' });
            await MVOA.sheetsUpdateRow(TAB_REQUESTS, freshRow.rowNumber, objToRow(REQUEST_COLS, updated));
          }
        } catch (e) { /* best-effort — the request itself is already safely saved either way */ }
      }
    }

    pendingAttachments = [];
    pendingEcNote = [];
    fillPrInApp = false;
    fillCsInApp = false;
    pettyCashType = 'Expense';
    await loadAll(true);
    currentView = 'mine';
    render(container);
  }

  // ───────────────────────────────────────────────────────────
  // MY REQUESTS
  // ───────────────────────────────────────────────────────────
  function statusBadge(text, colorClass) {
    const colors = {
      pending: '#8a6d00;background:#fdf1cf',
      approved: '#0f6e56;background:#eaf5ef',
      rejected: '#a32d2d;background:#fbeaea',
      paid: '#185fa5;background:#e6f1fb'
    };
    const c = colors[colorClass] || colors.pending; // never throw on an unrecognized class — worst case, wrong color, not a missing badge
    return `<span class="mvoa-badge" style="color:${c.split(';')[0]};background:${c.split('background:')[1]};">${escapeHtml(text)}</span>`;
  }

  // Who rejected a request and why — shown on the requester's own "My
  // Requests" card. request.ClosedBy is always present (set at rejection
  // time) even if the Approvals sheet read fails; the Stage/Comment come
  // from the matching Approvals row when available, so the requester
  // knows not just THAT it was rejected but by whom, at which stage
  // (rejection can happen at Secretary OR Treasurer level, even after an
  // earlier stage already approved), and what reason was given.
  // ADDED Oct 2026 — Stage value written on the FinanceApprovals row when
  // the Treasurer rejects a Payment Request AFTER its approval chain
  // finished (at Expense Sheet review, or before disbursement). Deliberately
  // not one of the chain's own stage keys (FM/OpsHead/Secretary/Treasurer/
  // President) so the stage engine, which only reacts to a Rejected row
  // at the stage it's currently on, ignores it — Status carries the result.
  const PAYMENT_REVIEW_STAGE = 'PaymentReview';
  function rejectionDetailHtml(request, approvals) {
    const rejection = (approvals || []).find(a => a.Decision === 'Rejected');
    const by = (rejection && rejection.ApproverName) || request.ClosedBy || 'Unknown';
    const stage = rejection ? (rejection.Stage === PAYMENT_REVIEW_STAGE ? 'Treasurer payment review' : rejection.Stage) : '';
    const comment = rejection ? (rejection.Comment || '').trim() : '';
    return `
      <div class="mvoa-list-item" style="margin:6px 0 0;background:#fbeaea;">
        <p style="margin:0;font-weight:600;color:#b3261e;">Rejected by ${escapeHtml(by)}${stage ? ' (' + escapeHtml(stage) + ' stage)' : ''}</p>
        <p class="muted" style="margin:4px 0 0;">${comment ? `"${escapeHtml(comment)}"` : 'No reason given.'}</p>
      </div>`;
  }

  // ADDED Oct 2026 — same purpose as rejectionDetailHtml just above, for
  // the new Withdraw action (see cancelRequest): whoever already approved
  // this request at an earlier stage needs to actually SEE that it was
  // pulled, not just have it silently vanish from their queue. Shown on
  // My Approvals (an approver who already acted) via the same
  // "visible to the previous level" pattern already used for a later
  // Rejection, and on My Requests for the requester's own record.
  function cancellationDetailHtml(request, approvals) {
    const cancellation = (approvals || []).find(a => a.Decision === 'Cancelled');
    const by = (cancellation && cancellation.ApproverName) || request.ClosedBy || 'the requester';
    const comment = cancellation ? (cancellation.Comment || '').trim() : '';
    return `
      <div class="mvoa-list-item" style="margin:6px 0 0;background:#fbeaea;">
        <p style="margin:0;font-weight:600;color:#b3261e;">🚫 Withdrawn by ${escapeHtml(by)}</p>
        <p class="muted" style="margin:4px 0 0;">${comment ? `"${escapeHtml(comment)}"` : 'No reason given.'}</p>
      </div>`;
  }

  // Full workflow trail for a single request — every stage this
  // request's rule actually requires, in order, with who acted on it and
  // when (or "still pending"), plus the attachments uploaded and, once
  // Approved, where it stands in the Payments pipeline. Shown on "My
  // Requests" so the requester can see the whole picture, not just the
  // current stage.
  async function renderRequestTrailHtml(request, approvals) {
    // Rebuilt as a true CHRONOLOGICAL event log rather than grouped by
    // stage — bug found in testing: grouping by stage bunched every
    // Secretary action together even when a Treasurer send-back
    // genuinely happened in between them chronologically, making a
    // correct sequence look wrong. This also naturally surfaces
    // Resubmitted events (previously invisible, since 'Initiator' isn't
    // a real approval stage), which were the missing piece explaining
    // "why did this jump."
    const stageLabels = {};
    if (request.RequestType === 'PaymentRequest') {
      const rule = paymentRuleFor(request.Category);
      ['FM', 'OpsHead', 'Secretary', 'Treasurer', 'President'].forEach(key => {
        if (rule[PAYMENT_STAGE_REQUIRED_COL[key]] === 'Yes') stageLabels[key] = PAYMENT_STAGE_LABEL[key];
      });
    } else {
      const rule = rulesCache.find(r => r.RuleID === request.RuleID) || {};
      if (rule.AdministrativeApprover) stageLabels['Administrative'] = `Administrative — ${rule.AdministrativeApprover}`;
      if (rule.FinancialApprover) stageLabels['Financial'] = `Financial — ${rule.FinancialApprover}`;
      if (rule.ECApprovalRequired === 'Yes' || rule.ECApprovalRequired === 'Ratification') stageLabels['EC'] = 'EC Approval';
      if (rule.AGMApprovalRequired === 'Yes') stageLabels['AGM'] = 'AGM Approval';
    }
    stageLabels['Initiator'] = 'With Requester';
    stageLabels[PAYMENT_REVIEW_STAGE] = 'Treasurer — payment review';

    const sortedApprovals = approvals.slice().sort((a, b) => (a.Timestamp || '').localeCompare(b.Timestamp || ''));
    const eventRowsHtml = sortedApprovals.map(a => {
      const label = stageLabels[a.Stage] || a.Stage;
      const icon = a.Decision === 'Approved' ? '✅' : a.Decision === 'SentBack' ? '🔁' : a.Decision === 'Resubmitted' ? '📤' : '❌';
      const color = a.Decision === 'Approved' ? 'green' : a.Decision === 'SentBack' ? '#8a6d00' : a.Decision === 'Resubmitted' ? '#185fa5' : '#b3261e';
      const verb = a.Decision === 'Resubmitted' ? 'Resubmitted by' : `${a.Decision} by`;
      // ADDED Sept 2026 — "Approve with modified amount": show the
      // revision inline on the event it happened on, in place of the
      // plain comment display (the rationale IS the comment on these
      // rows — see APPROVAL_COLS' note — so this replaces rather than
      // duplicates it).
      const detail = a.AmountModified === 'TRUE'
        ? ` — amount revised from ${formatAmount(a.AmountAtDecision)} to ${formatAmount(a.ModifiedAmount)}${a.Comment ? ` (reason: "${escapeHtml(a.Comment)}")` : ''}`
        : (a.Comment ? ` — "${escapeHtml(a.Comment)}"` : '');
      return `<p style="margin:3px 0;color:${color};">${icon} ${escapeHtml(label)} — ${verb} ${escapeHtml(a.ApproverName)} on ${formatDate(a.Timestamp)}${detail}</p>`;
    }).join('');

    // Whatever's currently pending, from the same state engine every
    // other view uses — guarantees this always matches reality rather
    // than being independently (and now correctly) re-derived here.
    const state = request.RequestType === 'PaymentRequest' ? computePaymentRequestState(request, approvals) : computeRequestState(request, approvals);
    // Bug found in testing: EC's running "X of Y" count is computed
    // (state.ecCount / state.quorum) but wasn't actually shown here — so
    // an EC-stage request just read as a flat "pending" no matter how
    // many of the required votes were already in, making it look stuck
    // even when it was correctly waiting on just one or two more people.
    const pendingHtml = (!state.rejected && !state.fullyApproved && state.stage)
      ? `<p class="muted" style="margin:3px 0;">⏳ ${escapeHtml(stageLabels[state.stage] || state.stage)}${state.stage === 'EC' ? ` (${state.ecCount} of ${state.quorum})` : ''} — pending</p>` : '';

    const stageRowsHtml = (eventRowsHtml || pendingHtml) ? (eventRowsHtml + pendingHtml) : '<p class="muted" style="margin:3px 0;">No approval stages required for this request.</p>';

    // Once Approved, the request moves into the Payments pipeline —
    // show that half of the journey too, same trail-style formatting.
    let paymentsTrailHtml = '';
    if (request.Status === 'Approved' && isSupersededByPaymentRequest(request)) {
      // See stageDescription's matching branch — this ATS's own checklist
      // never moves; the real disbursement happened off the linked
      // Payment Request instead.
      const linked = liveLinkedPayments(request.RequestID);
      const paid = linked.find(p => p.DisbursementStage === 'Paid');
      const active = linked[0];
      paymentsTrailHtml = paid
        ? `<p style="margin:10px 0 3px;color:green;">✅ Paid via linked Payment Request ${escapeHtml(paid.RequestID)}${paid.PaymentRef ? ' — Ref: ' + escapeHtml(paid.PaymentRef) : ''}</p>`
        : active.Status !== 'Approved'
          ? `<p style="margin:10px 0 3px;color:#8a6d00;">⏳ Linked Payment Request ${escapeHtml(active.RequestID)} submitted — awaiting its own approvals</p>`
          : `<p style="margin:10px 0 3px;color:#8a6d00;">⏳ Payment in progress — see linked Payment Request ${escapeHtml(active.RequestID)}</p>`;
    } else if (isPettyCashExpense(request) && request.Status === 'Approved') {
      // Approved (Secretary & Treasurer, pre-spend) but no Payment
      // Request linked yet — see stageDescription's matching branch.
      paymentsTrailHtml = `<p style="margin:10px 0 3px;color:#8a6d00;">⏳ Approved to spend — awaiting a linked "${PETTY_CASH_PAYMENT_TYPE}" Payment Request from the FM</p>`;
    } else if (request.Status === 'Approved' && requiresLinkedPaymentRequest(request)) {
      // GENERALIZED Sept 2026 — every other Approval-to-Spend that isn't
      // routed through the Disbursement Officer is in exactly the same
      // boat as Petty Cash above: Approved, but nothing for the
      // Accountant to act on yet until someone submits the linked
      // Payment Request carrying the real invoice — see
      // requiresLinkedPaymentRequest / stageDescription's matching branch.
      paymentsTrailHtml = `<p style="margin:10px 0 3px;color:#8a6d00;">⏳ Approved to spend — awaiting a linked Payment Request (with the actual invoice) before the Accountant can log it</p>`;
    } else if (request.Status === 'Approved') {
      const stage = request.DisbursementStage;
      // Categories flagged ProcuredByDisbursement (e.g. "On Line
      // Procurement") route through the Disbursement Officer FIRST —
      // stage sits at 'PendingProcurement' right after approval, before
      // the Accountant ever sees it. Bug found in testing: this checklist
      // never showed that step at all, and worse, its old `!!stage` check
      // for "Expense Sheet entry logged" read 'PendingProcurement' as
      // truthy and showed the Accountant step as already done before the
      // purchase had even happened. Both fixed below.
      const isProcurementFlow = ruleForRequest(request).ProcuredByDisbursement === 'Yes';
      // Timestamps for this section come from the actual Expense Sheet
      // row, not from the request — "Passed By"/"Approved By" are already
      // formatted "Name · date" stamps written at the exact moment the
      // Accountant logs the entry / the Treasurer reviews it (see
      // saveExpenseEntry/treasurerApprove), so they're the real per-step
      // history the "Approval trail:" section above already shows for
      // the spend-approval half of the journey. A failed/slow read here
      // must never break the rest of the trail, so it's best-effort —
      // the steps still render (just without a stamp) if this fails.
      let expenseEntry = null;
      if (request.ExpenseTab) {
        try { expenseEntry = await readExpenseRow(request.ExpenseTab, request.RequestID); } catch (e) { /* best-effort — trail still renders without timestamps */ }
      }
      const loggedStamp = expenseEntry && expenseEntry.row.PassedBy ? ` — ${escapeHtml(expenseEntry.row.PassedBy)}` : '';
      const reviewedStamp = expenseEntry && expenseEntry.row.ApprovedBy ? ` — ${escapeHtml(expenseEntry.row.ApprovedBy)}` : '';
      // ADDED Oct 2026 — prefer the Disbursement Officer's own explicit
      // PaymentReleaseDate over the in-app click timestamp (PaymentDate)
      // whenever it's on file — see markPaid/disbursePayment — falling
      // back to PaymentDate for any request Paid before this shipped,
      // which has no PaymentReleaseDate at all.
      const paidStamp = stage === 'Paid' && (request.PaymentReleaseDate || request.PaymentDate)
        ? ` — ${request.PaymentReleaseDate ? formatDateOnly(request.PaymentReleaseDate) : formatDate(request.PaymentDate)}` : '';
      const remarksStamp = stage === 'Paid' && request.PaymentRemarks ? ` — "${escapeHtml(request.PaymentRemarks)}"` : '';
      const steps = [];
      if (isProcurementFlow) {
        steps.push({ done: !!request.ProcuredBy, label: `Purchase made & invoice attached (Disbursement Officer)${request.ProcuredBy ? ' — ' + escapeHtml(request.ProcuredBy) : ''}` });
      }
      steps.push({ done: !!stage && stage !== 'PendingProcurement', label: `Expense Sheet entry logged (Accountant)${loggedStamp}` });
      steps.push({ done: stage === 'PendingPayment' || stage === 'Paid', label: `Treasurer review${reviewedStamp}` });
      steps.push({ done: stage === 'Paid', label: `Payment released${request.PaymentRef ? ' — Ref: ' + escapeHtml(request.PaymentRef) : ''}${paidStamp}${remarksStamp}` });
      paymentsTrailHtml = `
        <p style="margin:10px 0 3px;font-weight:600;">Payment release:</p>
        ${stage === 'NeedsCorrection' ? '<p style="margin:3px 0;color:#b3261e;">🔁 Sent back by Treasurer for correction — waiting on Accountant</p>' : ''}
        ${steps.map(s => `<p style="margin:3px 0;color:${s.done ? 'green' : 'inherit'};" class="${s.done ? '' : 'muted'}">${s.done ? '✅' : '⏳'} ${s.label}</p>`).join('')}`;
    }

    return `
      <div class="mvoa-list-item" style="margin:8px 0 0;background:var(--bg);">
        ${request.Description ? `<p style="margin:0 0 8px;">${escapeHtml(request.Description)}</p>` : ''}
        <p style="margin:0 0 3px;font-weight:600;">Approval trail:</p>
        ${stageRowsHtml}
        ${paymentsTrailHtml}
        ${attachmentLinksHtml(request) || '<p class="muted" style="margin:8px 0 0;">No attachments.</p>'}
      </div>`;
  }

  // ADDED Sept 2026 — same "🔒 Closed · " prefix treatment as
  // stageDescription above, for the coarser badge this function draws
  // (used when the finer approvals-based one can't be computed yet).
  // displayStatusInner returns a plain {text, cls} pair (not a rendered
  // badge) purely so this wrapper can prefix the text before handing it
  // to statusBadge — every existing call site still just gets back the
  // final HTML string from displayStatus itself, unchanged.
  function displayStatus(request) {
    const inner = displayStatusInner(request);
    const text = isAtsDisabled(request) ? `🔒 Closed · ${inner.text}` : inner.text;
    return statusBadge(text, inner.cls);
  }
  function displayStatusInner(request) {
    if (request.Status === 'Cancelled') return { text: `🚫 Withdrawn by requester${request.ClosedDate ? ' · ' + formatDate(request.ClosedDate) : ''}`, cls: 'rejected' };
    if (request.Status === 'Rejected') return { text: 'Rejected', cls: 'rejected' };
    if (request.Status === 'Approved' && request.PaymentStatus === 'Paid') return { text: 'Paid', cls: 'paid' };
    if (request.Status === 'Approved' && (isPettyCashExpense(request) || requiresLinkedPaymentRequest(request))) return { text: `Approved — awaiting linked Payment Request${sinceText(request)}`, cls: 'approved' };
    if (request.Status === 'Approved') return { text: `Approved — awaiting payment${sinceText(request)}`, cls: 'approved' };
    return { text: `Pending approval${sinceText(request)}`, cls: 'pending' };
  }

  // ───────────────────────────────────────────────────────────
  // MY APPROVALS — every decision THIS user has made (Approved or
  // Rejected), across every stage type (Administrative/Financial/EC/AGM
  // for Schedule A/B/C, FM/OpsHead/Secretary/Treasurer/President for
  // Schedule D), newest first. Read-only history — same visual language
  // as My Requests, but from the approver's side of the transaction.
  // ───────────────────────────────────────────────────────────
  // ADDED Dec 2026 — "My Approvals" can now be switched between the
  // person's OWN decisions (default, unchanged) and EVERY decision made
  // by anyone holding the same role (e.g. all Treasurer approvals/
  // rejections, whoever made them). Role is worked out with the same
  // role/title matching the approval engine uses (roleMatchesToken), so
  // "same role" means exactly what it means everywhere else in Finance.
  let myApprovalsScope = 'mine'; // 'mine' | 'role'
  const MY_APPROVALS_ROLE_TOKENS = [['treasurer', 'Treasurer'], ['secretary', 'Secretary'], ['president', 'President'], ['operations head', 'Operations Head'], ['fm', 'FM']];
  function myApprovalsRoleGroup(person) {
    const hits = MY_APPROVALS_ROLE_TOKENS.filter(([tok]) => roleMatchesToken(person, tok));
    return { tokens: hits.map(h => h[0]), label: hits.map(h => h[1]).join(' / ') };
  }

  async function renderMyApprovals(body, container, filterMode) {
    const user = effectiveUser();
    const viewerPerson = viewAsPerson || rolesCache.find(p => p.Name === user.name) || { Role: user.role, Title: user.title };
    const roleGroup = myApprovalsRoleGroup(viewerPerson);
    const hasRoleView = roleGroup.tokens.length > 0;
    if (!hasRoleView) myApprovalsScope = 'mine';
    const scopeRole = hasRoleView && myApprovalsScope === 'role';
    const scopeToggleHtml = hasRoleView ? `
      <div style="display:flex;gap:8px;flex-wrap:wrap;margin:0 0 12px;">
        <button class="fin-myapprovals-scope-btn ${scopeRole ? 'btn-secondary' : 'btn-primary'}" data-scope="mine" style="margin:0;font-size:0.85rem;padding:5px 12px;">👤 My decisions</button>
        <button class="fin-myapprovals-scope-btn ${scopeRole ? 'btn-primary' : 'btn-secondary'}" data-scope="role" style="margin:0;font-size:0.85rem;padding:5px 12px;">👥 All ${escapeHtml(roleGroup.label)} decisions</button>
      </div>` : '';
    const wireScopeToggle = () => {
      body.querySelectorAll('.fin-myapprovals-scope-btn').forEach(btn => {
        btn.addEventListener('click', () => {
          myApprovalsScope = btn.dataset.scope;
          renderMyApprovals(body, container, filterMode);
        });
      });
    };
    body.innerHTML = `<p class="muted">Loading your approval history…</p>`;
    let allApprovals = [];
    let allNotes = [];
    try {
      const [approvalRows, noteRows] = await Promise.all([
        MVOA.sheetsRead(TAB_APPROVALS),
        MVOA.sheetsRead(TAB_NOTES)
      ]);
      allApprovals = approvalRows.slice(1).map((r, i) => rowToObj(APPROVAL_COLS, r, i + 2));
      allNotes = noteRows.slice(1).map((r, i) => rowToObj(NOTE_COLS, r, i + 2));
    } catch (e) {
      body.innerHTML = `<p class="error-text">Could not load approval history: ${escapeHtml(e.message)}</p>`;
      return;
    }
    const mine = allApprovals.filter(a => scopeRole ? approvalMatchesGroup(a, roleGroup.tokens) : a.ApproverName === user.name)
      .filter(a => {
        if (!filterMode) return true;
        const req = requestsCache.find(r => r.RequestID === a.RequestID);
        if (!req) return true; // don't hide history just because the request record can't be found
        return filterMode === 'spend' ? req.RequestType !== 'PaymentRequest' : req.RequestType === 'PaymentRequest';
      })
      // REVISED Nov 2026 — newest-INITIATED request first (same as every
      // other list); the decision time only breaks ties between several
      // decisions on the same request.
      .sort((a, b) => {
        const ra = requestsCache.find(r => r.RequestID === a.RequestID);
        const rb = requestsCache.find(r => r.RequestID === b.RequestID);
        if (ra && rb && ra.RequestID !== rb.RequestID) return compareRequestedDesc(ra, rb);
        if (!!ra !== !!rb) return ra ? -1 : 1; // history with no matching request sinks to the bottom
        return (b.Timestamp || '').localeCompare(a.Timestamp || '');
      });
    if (!mine.length) {
      body.innerHTML = scopeToggleHtml + (scopeRole
        ? `<p class="muted">No approvals or rejections have been recorded yet by anyone holding the ${escapeHtml(roleGroup.label)} role.</p>`
        : `<p class="muted">You haven't approved or rejected anything yet.</p>`);
      wireScopeToggle();
      return;
    }
    body.innerHTML = scopeToggleHtml + mine.map((a, i) => {
      const req = requestsCache.find(r => r.RequestID === a.RequestID);
      const ok = a.Decision === 'Approved';
      const who = a.ApproverName === user.name ? 'You' : (a.ApproverName || 'Someone');
      // Now uses the same shared NotesOpenedAt tracking as My Requests
      // and Approval Queue (see markNotesOpened/markNotesUnread) — was
      // previously a timestamp-comparison proxy that could never clear
      // once actually viewed. This is the real thing: clears the moment
      // anyone opens the thread, resets the moment a new note lands.
      const noteCount = allNotes.filter(n => n.RequestID === a.RequestID).length;
      const approvalsForThisRequest = allApprovals.filter(x => x.RequestID === a.RequestID);
      return `
        <div class="mvoa-list-item">
          <div class="mvoa-row fin-myapproval-trail-toggle" data-idx="${i}" style="cursor:pointer;">
            <strong>${req ? escapeHtml(req.Category) + ' — ' + formatAmount(req.Amount) : escapeHtml(a.RequestID)}</strong>
            <span class="mvoa-badge" style="color:${ok ? '#0f6e56' : '#a32d2d'};background:${ok ? '#eaf5ef' : '#fbeaea'};" title="This is the specific decision ${escapeHtml(a.ApproverName === user.name ? 'YOU' : (a.ApproverName || 'someone'))} made — not necessarily the request's current stage, which may have moved on since.">${ok ? '✅' : '❌'} ${escapeHtml(who)} ${a.Decision === 'Approved' ? 'approved' : a.Decision.toLowerCase()}: ${escapeHtml(a.Stage)}</span>
          </div>
          ${req && req.Vendor ? `<p class="muted" style="margin:4px 0;">To: ${escapeHtml(req.Vendor)}</p>` : ''}
          <p class="muted" style="margin:4px 0;font-size:0.8rem;">${formatDate(a.Timestamp)}${req ? ' · Requested by ' + escapeHtml(req.RequestedBy) : ''}</p>
          ${
            // ADDED Sept 2026 — "Approve with modified amount": on the row
            // where YOU were the one who modified it, show the change
            // itself (Comment holds your rationale, reused here rather
            // than also printed bare below — see APPROVAL_COLS' note).
            a.AmountModified === 'TRUE'
              ? `<p style="margin:4px 0;color:#185fa5;">✏️ ${escapeHtml(who)} approved this at a modified amount: ${formatAmount(a.AmountAtDecision)} → ${formatAmount(a.ModifiedAmount)}${a.Comment ? ` — reason: "${escapeHtml(a.Comment)}"` : ''}</p>`
              : (a.Comment ? `<p style="margin:4px 0;">"${escapeHtml(a.Comment)}"</p>` : '')
          }
          ${
            // Per explicit instruction: an earlier approver should see if
            // the amount they approved was later revised — at ANY later
            // stage, by anyone, whether or not this row itself was the
            // revision. req.Amount is always the current, live figure
            // (every revision only ever moves it forward), so it's always
            // an accurate "now" to show regardless of how many revisions
            // happened after this decision.
            req && approvalsForThisRequest.some(x => x.AmountModified === 'TRUE' && (x.Timestamp || '') > (a.Timestamp || ''))
              ? `<p style="margin:4px 0;color:#8a6d00;">⚠️ This request's amount was later revised — now ${formatAmount(req.Amount)}.</p>`
              : ''
          }
          ${
            // "Visible to the previous level" (Sept 2026 instruction, when
            // Send Back was removed): this approver's OWN decision here was
            // Approved, but the request was later Rejected by someone else
            // further down the chain — surface that outcome right on this
            // card instead of leaving it discoverable only via View
            // Details, so a previous-stage approver actually sees it
            // without having to go looking.
            ok && req && req.Status === 'Rejected' ? rejectionDetailHtml(req, approvalsForThisRequest) : ''
          }
          ${
            // Same "visible to the previous level" pattern as the Rejected
            // block just above, for the new Withdraw action (see
            // cancelRequest) — an approver who already acted at an earlier
            // stage needs to actually see that the requester pulled this
            // request, not just have it silently vanish from their queue.
            ok && req && req.Status === 'Cancelled' ? cancellationDetailHtml(req, approvalsForThisRequest) : ''
          }
          ${req && hasUnreadNote(req, noteCount) ? `<p style="margin:4px 0;color:#b3261e;font-weight:600;">🆕 New note</p>` : ''}
          ${req ? `<button class="fin-myapproval-trail-toggle-btn btn-secondary" data-idx="${i}" style="font-size:0.8rem;padding:4px 10px;margin-top:6px;">🔍 View Details</button>` : ''}
          ${req ? notesButtonHtml(req, noteCount, 'fin-myapproval-notes-toggle', `data-idx="${i}" style="margin-top:6px;"`) : ''}
          ${req ? disableAtsButtonHtml(req) : ''}
          <div class="fin-myapproval-trail-body hidden" data-idx="${i}"></div>
          <div class="fin-myapproval-notes-body hidden" data-idx="${i}"></div>
        </div>`;
    }).join('');

    async function toggleTrail(idx) {
      const trailBody = body.querySelector(`.fin-myapproval-trail-body[data-idx="${idx}"]`);
      if (!trailBody) return;
      const isHidden = trailBody.classList.contains('hidden');
      if (!isHidden) { trailBody.classList.add('hidden'); return; }
      trailBody.classList.remove('hidden');
      const a = mine[idx];
      const req = requestsCache.find(r => r.RequestID === a.RequestID);
      const approvals = allApprovals.filter(x => x.RequestID === a.RequestID);
      if (!req) { trailBody.innerHTML = '<p class="muted">Request no longer available.</p>'; return; }
      trailBody.innerHTML = `<p class="muted">Loading…</p>`;
      try {
        trailBody.innerHTML = await renderRequestTrailHtml(req, approvals);
      } catch (e) {
        trailBody.innerHTML = `<p class="error-text">Could not load the full trail: ${escapeHtml(e.message)}</p>`;
      }
    }
    body.querySelectorAll('.fin-myapproval-trail-toggle, .fin-myapproval-trail-toggle-btn').forEach(el => {
      el.addEventListener('click', () => toggleTrail(el.dataset.idx));
    });
    // Bug found in testing: My Approvals had no way to see or add Notes —
    // an approver who acted on something earlier had no path back to a
    // question someone left later (e.g. Treasurer asking Secretary
    // something after Secretary's part was already done), since it's not
    // in their Approval Queue anymore and they didn't request it either.
    body.querySelectorAll('.fin-myapproval-notes-toggle').forEach(btn => {
      btn.addEventListener('click', async () => {
        const idx = btn.dataset.idx;
        const notesBody = body.querySelector(`.fin-myapproval-notes-body[data-idx="${idx}"]`);
        const isHidden = notesBody.classList.contains('hidden');
        if (!isHidden) { notesBody.classList.add('hidden'); btn.textContent = '💬 Notes'; return; }
        notesBody.classList.remove('hidden');
        await renderNotesThread(notesBody, mine[idx].RequestID, btn, !isViewingAs(), container);
      });
    });

    body.querySelectorAll('.fin-disable-ats-toggle').forEach(btn => {
      btn.addEventListener('click', () => toggleDisableAts(btn.dataset.requestId, container));
    });
    wireScopeToggle();
  }

  async function renderMine(body, container, filterMode) {
    const user = effectiveUser();
    const list = requestsCache.filter(r => r.RequestedBy === user.name)
      .filter(r => !filterMode || (filterMode === 'spend' ? r.RequestType !== 'PaymentRequest' : r.RequestType === 'PaymentRequest'))
      .sort(compareRequestedDesc);
    if (!list.length) {
      body.innerHTML = `<p class="muted">You haven't submitted any requests yet.</p>`;
      return;
    }
    body.innerHTML = `<p class="muted">Loading current status…</p>`;
    let allApprovals = [];
    let allNotes = [];
    try {
      const [approvalRows, noteRows] = await Promise.all([
        MVOA.sheetsRead(TAB_APPROVALS),
        MVOA.sheetsRead(TAB_NOTES)
      ]);
      allApprovals = approvalRows.slice(1).map((r, i) => rowToObj(APPROVAL_COLS, r, i + 2));
      allNotes = noteRows.slice(1).map((r, i) => rowToObj(NOTE_COLS, r, i + 2));
    } catch (e) { /* fall back to coarse status below if this fails */ }

    body.innerHTML = list.map(r => {
      if (isItemNew(r)) return newItemCardHtml(r, r.Vendor ? `<p class="muted" style="margin:4px 0;">To: ${escapeHtml(r.Vendor)}</p>` : '');
      const approvals = allApprovals.filter(a => a.RequestID === r.RequestID);
      const noteCount = allNotes.filter(n => n.RequestID === r.RequestID).length;
      let badge;
      try {
        badge = (allApprovals.length || r.Status !== 'PendingApproval') ? stageBadgeHtml(r, approvals) : displayStatus(r);
      } catch (e) {
        // A request whose RuleID no longer matches anything in
        // FinanceApprovalRules (e.g. an older test row from before the
        // rules sheet was rebuilt) shouldn't blank out its badge — fall
        // back to the coarse Status-only badge, which never depends on
        // rule lookups.
        badge = displayStatus(r);
      }
      return `
      <div class="mvoa-list-item" data-request-id="${escapeHtml(r.RequestID)}">
        <div class="mvoa-row fin-mine-trail-toggle" data-request-id="${escapeHtml(r.RequestID)}" style="cursor:pointer;">
          <strong>${escapeHtml(r.Category)} — ${formatAmount(r.Amount)}</strong>
          ${badge}
        </div>
        ${r.Vendor ? `<p class="muted" style="margin:4px 0;">To: ${escapeHtml(r.Vendor)}</p>` : ''}
        <p class="muted" style="margin:4px 0;font-size:0.8rem;">Submitted ${formatDate(r.RequestedDate)}</p>
        ${paymentReferenceLineHtml(r)}
        ${r.Status === 'Rejected' ? rejectionDetailHtml(r, approvals) : ''}
        ${r.Status === 'Cancelled' ? cancellationDetailHtml(r, approvals) : ''}
        ${hasUnreadNote(r, noteCount) ? `<p style="margin:4px 0;color:#b3261e;font-weight:600;">🆕 New note</p>` : ''}
        <div style="display:flex;gap:8px;flex-wrap:wrap;margin-top:6px;">
          <button class="fin-mine-trail-toggle-btn btn-secondary" data-request-id="${escapeHtml(r.RequestID)}" style="font-size:0.8rem;padding:4px 10px;">🔍 View Details</button>
          ${notesButtonHtml(r, noteCount, 'fin-mine-notes-toggle', `data-request-id="${escapeHtml(r.RequestID)}"`)}
          ${disableAtsButtonHtml(r)}
          ${manageAttachmentsButtonHtml(r)}
          ${cancelButtonHtml(r)}
        </div>
        <div class="fin-mine-trail-body hidden" data-request-id="${escapeHtml(r.RequestID)}"></div>
        <div class="fin-mine-notes-body hidden" data-request-id="${escapeHtml(r.RequestID)}"></div>
        <div class="fin-mine-attachments-body hidden" data-request-id="${escapeHtml(r.RequestID)}"></div>
      </div>
    `; }).join('');
    wireNewItemCards(body, () => render(container));

    async function toggleTrail(id) {
      const trailBody = body.querySelector(`.fin-mine-trail-body[data-request-id="${id}"]`);
      const isHidden = trailBody.classList.contains('hidden');
      if (!isHidden) { trailBody.classList.add('hidden'); return; }
      trailBody.classList.remove('hidden');
      const r = list.find(x => x.RequestID === id);
      const approvals = allApprovals.filter(a => a.RequestID === id);
      trailBody.innerHTML = `<p class="muted">Loading…</p>`;
      try {
        trailBody.innerHTML = await renderRequestTrailHtml(r, approvals);
      } catch (e) {
        trailBody.innerHTML = `<p class="error-text">Could not load the full trail: ${escapeHtml(e.message)}</p>`;
      }
    }
    body.querySelectorAll('.fin-mine-trail-toggle, .fin-mine-trail-toggle-btn').forEach(el => {
      el.addEventListener('click', () => toggleTrail(el.dataset.requestId));
    });

    body.querySelectorAll('.fin-mine-notes-toggle').forEach(btn => {
      btn.addEventListener('click', async () => {
        const id = btn.dataset.requestId;
        const notesBody = body.querySelector(`.fin-mine-notes-body[data-request-id="${id}"]`);
        const isHidden = notesBody.classList.contains('hidden');
        if (!isHidden) { notesBody.classList.add('hidden'); btn.textContent = '💬 Notes'; return; }
        notesBody.classList.remove('hidden');
        await renderNotesThread(notesBody, id, btn, !isViewingAs(), container);
      });
    });

    body.querySelectorAll('.fin-disable-ats-toggle').forEach(btn => {
      btn.addEventListener('click', () => toggleDisableAts(btn.dataset.requestId, container));
    });

    body.querySelectorAll('.fin-manage-attachments-toggle').forEach(btn => {
      btn.addEventListener('click', async () => {
        const id = btn.dataset.requestId;
        const mgrBody = body.querySelector(`.fin-mine-attachments-body[data-request-id="${id}"]`);
        const isHidden = mgrBody.classList.contains('hidden');
        if (!isHidden) { mgrBody.classList.add('hidden'); return; }
        mgrBody.classList.remove('hidden');
        const r = list.find(x => x.RequestID === id);
        if (r) await renderAttachmentManager(mgrBody, r, container);
      });
    });

    body.querySelectorAll('.fin-cancel-request-btn').forEach(btn => {
      btn.addEventListener('click', () => {
        const id = btn.dataset.requestId;
        const r = list.find(x => x.RequestID === id);
        // Heads-up baked right into the same prompt (no extra dialog,
        // matching this app's existing Reject/Disable-ATS pattern) when
        // withdrawing this ATS will also cascade-withdraw Payment
        // Requests already linked to it — see cancelRequest/
        // cascadeCancelTargets.
        const cascadeCount = r && r.RequestType !== 'PaymentRequest' ? cascadeCancelTargets(id).length : 0;
        const promptMsg = cascadeCount
          ? `Reason for withdrawing this request (required).\n\nNote: ${cascadeCount} Payment Request${cascadeCount > 1 ? 's' : ''} already linked to it (not yet paid) will be withdrawn automatically too.`
          : 'Reason for withdrawing this request (required):';
        const reason = prompt(promptMsg);
        if (reason && reason.trim()) runOnce(btn, 'Withdrawing…', () => cancelRequest(id, reason.trim(), container));
      });
    });
  }

  async function renderNotesThread(notesBody, requestId, toggleBtn, canWrite, container, markOpened = true) {
    notesBody.innerHTML = `<p class="muted" style="font-size:0.8rem;padding:8px 0;">Loading notes…</p>`;
    let notes;
    try {
      const rows = await MVOA.sheetsRead(TAB_NOTES);
      notes = rows.slice(1).map((r, i) => rowToObj(NOTE_COLS, r, i + 2)).filter(n => n.RequestID === requestId);
    } catch (e) {
      notesBody.innerHTML = `<p class="error-text">Could not load notes: ${escapeHtml(e.message)}</p>`;
      return;
    }
    // Only mark opened on a genuine "someone viewed this" moment — NOT
    // on the recursive refresh right after posting a note (that call
    // passes markOpened=false), or the poster's own view would
    // immediately clear the flag before anyone else ever saw it.
    if (markOpened && notes.length) {
      await markNotesOpened(requestId);
      // Bug found in testing: the "My Approvals" nav badge only gets
      // recomputed inside loadAll() — opening a notes thread never
      // triggered that, so the badge count stayed stuck even after
      // every flagged item had been viewed. Patches just the badge's
      // DOM text directly (not a full render()), so it doesn't disrupt
      // the notes panel that was just opened.
      if (container) await refreshMyApprovalsBadge(container);
    }
    if (toggleBtn) toggleBtn.textContent = `💬 Notes (${notes.length})`;
    const notesHtml = notes.length
      ? notes.map(n => `
          <div style="border-left:3px solid var(--mvoa-blue);padding:6px 10px;margin-bottom:8px;background:var(--bg);border-radius:0 6px 6px 0;">
            <div class="mvoa-row" style="margin-bottom:2px;">
              <strong style="font-size:0.85rem;">${escapeHtml(n.Author)}</strong>
              <span class="muted" style="font-size:0.75rem;">${formatDate(n.Timestamp)}</span>
            </div>
            <p style="margin:0;font-size:0.9rem;">${escapeHtml(n.Note)}</p>
          </div>`).join('')
      : `<p class="muted" style="font-size:0.8rem;padding:4px 0;">No notes yet.</p>`;

    const addForm = canWrite ? `
      <div style="margin-top:8px;">
        <textarea id="fin-note-text-${requestId}" rows="2" placeholder="Ask a question or leave a clarification…" style="width:100%;border:1px solid var(--border);border-radius:8px;padding:8px;font-size:0.9rem;resize:vertical;box-sizing:border-box;"></textarea>
        <button class="btn-primary fin-note-submit" data-request-id="${requestId}" style="margin-top:6px;width:100%;">Add Note</button>
        <p class="error-text fin-note-error" style="min-height:1em;margin-top:4px;"></p>
      </div>` : '';

    notesBody.innerHTML = `
      <div style="margin-top:8px;padding:10px;background:var(--card-bg);border:1px solid var(--border);border-radius:var(--radius);">
        ${notesHtml}
        ${addForm}
      </div>`;

    if (canWrite) {
      const submitBtn = notesBody.querySelector('.fin-note-submit');
      const textarea = notesBody.querySelector(`#fin-note-text-${requestId}`);
      const errEl = notesBody.querySelector('.fin-note-error');
      submitBtn.addEventListener('click', async () => {
        const text = textarea.value.trim();
        errEl.textContent = '';
        if (!text) { errEl.textContent = 'Note cannot be empty.'; return; }
        setBtnBusy(submitBtn, 'Saving…');
        try {
          const user = MVOA.getUser();
          const existingIds = [];
          const noteId = MVOA.nextId('NOTE', existingIds);
          const row = { NoteID: noteId, RequestID: requestId, Author: user.name, Timestamp: new Date().toISOString(), Note: text };
          await MVOA.sheetsAppend(TAB_NOTES, objToRow(NOTE_COLS, row));
          await markNotesUnread(requestId);
          textarea.value = '';
          await renderNotesThread(notesBody, requestId, toggleBtn, canWrite, container, false);
        } catch (e) {
          errEl.textContent = 'Could not save note: ' + escapeHtml(e.message);
          clearBtnBusy(submitBtn, 'Add Note');
        }
      });
    }
  }

  // ───────────────────────────────────────────────────────────
  // APPROVED ATS — ADDED Sept 2026, per explicit request: every fully-
  // approved Standard/Spend-Approval request, across EVERY requester —
  // not just "my own" (My Requests) or "ones I personally acted on" (My
  // Approvals), neither of which reliably surfaces every ATS to every
  // Secretary/Treasurer/President (e.g. a President who never had to
  // approve a lower-tier request that never reached EC/AGM would never
  // see it in their own My Approvals history). This is the one place
  // guaranteed to list every approved ATS regardless of who submitted or
  // approved it, so Disable/Enable is actually reachable for all of
  // them. Read-only browse for anyone with access to this tab; the
  // Disable/Enable button itself still gates on canDisableAts (checked
  // against the REAL logged-in identity, same as everywhere else).
  // ───────────────────────────────────────────────────────────
  // ───────────────────────────────────────────────────────────
  // OVERVIEW (ADDED Oct 2026) — one read-only place to see EVERY
  // Approval to Spend (ATS) and Payment Request (ATP) that has ever been
  // initiated, with where each one currently stands. Requested because
  // the other tabs are all scoped to a workflow step (my requests, my
  // queue, approved-only…), so there was no single "show me everything"
  // view. Two ways to slice the same data:
  //   • 'ats' — each ATS as a card with the ATPs raised against it nested
  //     underneath (so you can see approved vs. actually-paid at a glance).
  //   • 'atp' — every ATP grouped by what it was raised AGAINST: an ATS,
  //     a Contract, or neither (Salaries, utilities, petty cash, etc. —
  //     grouped by their Payment Type, which is stored in Category).
  // Purely a reader: it never writes anything, so it's safe under View As
  // and Read Only. Status text/colours come from the same stageDescription
  // the other tabs use, so this can never disagree with them.
  // ───────────────────────────────────────────────────────────
  let overviewMode = 'ats';       // 'ats' | 'atp'
  let overviewBucket = 'all';     // 'all' | 'pending' | 'approved' | 'paid' | 'rejected'
  let overviewSearch = '';

  const OVERVIEW_BUCKETS = [
    { key: 'all', label: 'All' },
    { key: 'pending', label: '⏳ Pending approval' },
    { key: 'approved', label: '✅ Approved · not yet paid' },
    { key: 'paid', label: '💰 Paid' },
    { key: 'rejected', label: '🚫 Rejected / Withdrawn' }
  ];
  function overviewBucketOf(r) {
    if (r.Status === 'Cancelled' || r.Status === 'Rejected') return 'rejected';
    if (r.Status !== 'Approved') return 'pending';
    let cls = '';
    try { cls = stageDescriptionInner(r, []).cls; } catch (e) { /* fall through to 'approved' */ }
    return cls === 'paid' ? 'paid' : 'approved';
  }
  // Where an ATP was raised against. An ATS link wins when that ATS
  // actually exists; otherwise a ContractID; otherwise it's a standalone
  // payment (Salaries, utilities, Petty Cash…). Both views use this one
  // function so they always partition the ATPs identically.
  function overviewAtpSource(p) {
    if (p.LinkedSpendRequestID && requestsCache.some(x => x.RequestID === p.LinkedSpendRequestID)) return 'ats';
    if (p.ContractID) return 'contract';
    return 'other';
  }

  async function renderOverviewTab(body, container) {
    body.innerHTML = `<p class="muted">Loading overview…</p>`;
    let allApprovals = [];
    try {
      const approvalRows = await MVOA.sheetsRead(TAB_APPROVALS);
      allApprovals = approvalRows.slice(1).map((r, i) => rowToObj(APPROVAL_COLS, r, i + 2));
    } catch (e) { /* badges fall back to the coarse status below */ }

    const byDateDesc = compareRequestedDesc;
    const allAts = requestsCache.filter(r => r.RequestType !== 'PaymentRequest').sort(byDateDesc);
    const allAtp = requestsCache.filter(r => r.RequestType === 'PaymentRequest').sort(byDateDesc);
    const bucketCache = {};
    const bucketOf = (r) => bucketCache[r.RequestID] || (bucketCache[r.RequestID] = overviewBucketOf(r));

    const contractFor = (id) => contractsCache.find(c => c.ContractID === id);
    const haystack = (r) => {
      const parts = [r.RequestID, r.Category, r.Vendor, r.Description, r.RequestedBy, r.ContractID, r.LinkedSpendRequestID, r.PaymentRef];
      const c = r.ContractID ? contractFor(r.ContractID) : null;
      if (c) parts.push(c.Vendor, c.Nature);
      const a = r.LinkedSpendRequestID ? requestsCache.find(x => x.RequestID === r.LinkedSpendRequestID) : null;
      if (a) parts.push(a.Vendor, a.Category);
      return parts.filter(Boolean).join(' ').toLowerCase();
    };
    const matches = (r) => {
      if (overviewBucket !== 'all' && bucketOf(r) !== overviewBucket) return false;
      const q = overviewSearch.trim().toLowerCase();
      return !q || haystack(r).includes(q);
    };

    body.innerHTML = `
      <div class="mvoa-row" style="gap:8px;flex-wrap:wrap;margin-bottom:8px;">
        <button class="ops-tab-btn ov-mode-btn" data-mode="ats">📋 By Approval to Spend (ATS)</button>
        <button class="ops-tab-btn ov-mode-btn" data-mode="atp">💵 By Payment Request (ATP)</button>
      </div>
      <input id="ov-search" type="search" placeholder="Search ID, vendor, category, contract, requester…" style="width:100%;box-sizing:border-box;margin-bottom:8px;" value="${escapeHtml(overviewSearch)}">
      <div id="ov-chips" style="display:flex;gap:6px;flex-wrap:wrap;margin-bottom:8px;"></div>
      <p id="ov-totals" class="muted" style="margin:0 0 10px;"></p>
      <div id="ov-list"></div>`;

    const trailCache = {};

    function itemHtml(r, opts) {
      const approvals = allApprovals.filter(a => a.RequestID === r.RequestID);
      let badge;
      try { badge = stageBadgeHtml(r, approvals); } catch (e) { badge = displayStatus(r); }
      const isAtp = r.RequestType === 'PaymentRequest';
      const bucket = bucketOf(r);
      const paidOn = bucket === 'paid' && isAtp ? (r.PaymentReleaseDate ? formatDateOnly(r.PaymentReleaseDate) : r.PaymentDate ? formatDate(r.PaymentDate) : '') : '';
      return `
        <div class="mvoa-list-item" style="${opts && opts.nested ? 'margin:6px 0 0 14px;' : ''}">
          <div class="mvoa-row">
            <strong>${escapeHtml(r.RequestID)} · ${escapeHtml(r.Category)} — ${formatAmount(r.Amount)}</strong>
            ${badge}
          </div>
          ${r.Vendor ? `<p class="muted" style="margin:4px 0;">To: ${escapeHtml(r.Vendor)}</p>` : ''}
          ${opts && opts.showRef ? paymentReferenceLineHtml(r) : ''}
          <p class="muted" style="margin:4px 0;font-size:0.8rem;">By ${escapeHtml(r.RequestedBy)} · ${formatDate(r.RequestedDate)}${paidOn ? ` · Paid ${escapeHtml(paidOn)}` : ''}${r.PaymentRef && bucket === 'paid' ? ` · Ref ${escapeHtml(r.PaymentRef)}` : ''}</p>
          <button class="btn-secondary ov-detail-btn" data-request-id="${escapeHtml(r.RequestID)}" style="font-size:0.8rem;padding:4px 10px;">🔍 View Details</button>
          <div class="ov-trail hidden" data-request-id="${escapeHtml(r.RequestID)}"></div>
        </div>`;
    }

    function sumAmount(list) { return list.reduce((s, r) => s + (Number(r.Amount) || 0), 0); }

    function drawChips() {
      const base = overviewMode === 'ats' ? allAts : allAtp;
      const count = (k) => k === 'all' ? base.length : base.filter(r => bucketOf(r) === k).length;
      body.querySelector('#ov-chips').innerHTML = OVERVIEW_BUCKETS.map(b => {
        const active = overviewBucket === b.key;
        return `<button class="ov-chip" data-bucket="${b.key}" style="border-radius:14px;padding:4px 10px;font-size:0.82rem;cursor:pointer;border:1px solid var(--mvoa-blue);${active ? 'background:var(--mvoa-blue);color:#fff;' : 'background:#fff;color:var(--mvoa-blue);'}">${b.label} (${count(b.key)})</button>`;
      }).join('');
      body.querySelectorAll('.ov-chip').forEach(btn => btn.addEventListener('click', () => {
        overviewBucket = btn.dataset.bucket;
        drawChips(); drawList();
      }));
      body.querySelectorAll('.ov-mode-btn').forEach(btn => btn.classList.toggle('active', btn.dataset.mode === overviewMode));
    }

    function drawList() {
      const listEl = body.querySelector('#ov-list');
      const totalsEl = body.querySelector('#ov-totals');
      if (overviewMode === 'ats') drawAtsView(listEl, totalsEl); else drawAtpView(listEl, totalsEl);
      listEl.querySelectorAll('.ov-detail-btn').forEach(btn => btn.addEventListener('click', async () => {
        const id = btn.dataset.requestId;
        const trailBody = listEl.querySelector(`.ov-trail[data-request-id="${id}"]`);
        if (!trailBody.classList.contains('hidden')) { trailBody.classList.add('hidden'); return; }
        trailBody.classList.remove('hidden');
        const r = requestsCache.find(x => x.RequestID === id);
        trailBody.innerHTML = `<p class="muted">Loading…</p>`;
        try {
          trailBody.innerHTML = await renderRequestTrailHtml(r, allApprovals.filter(a => a.RequestID === id));
        } catch (e) {
          trailBody.innerHTML = `<p class="error-text">Could not load the full trail: ${escapeHtml(e.message)}</p>`;
        }
      }));
    }

    function drawAtsView(listEl, totalsEl) {
      const atpsOf = (ats) => allAtp.filter(p => p.LinkedSpendRequestID === ats.RequestID && overviewAtpSource(p) === 'ats');
      const shown = [];
      allAts.forEach(a => {
        const kids = atpsOf(a);
        const selfMatch = matches(a);
        const kidMatches = kids.filter(matches);
        if (!selfMatch && !kidMatches.length) return;
        shown.push({ ats: a, kids: selfMatch ? kids : kidMatches });
      });
      const approvedAts = allAts.filter(a => ['approved', 'paid'].includes(bucketOf(a)));
      const liveAtp = allAtp.filter(p => !['rejected'].includes(bucketOf(p)));
      const paidAtp = allAtp.filter(p => bucketOf(p) === 'paid');
      totalsEl.textContent = `${allAts.length} ATS · approved ${formatAmount(sumAmount(approvedAts))} · ${liveAtp.length} payment requests raised (${formatAmount(sumAmount(liveAtp))}) · ${paidAtp.length} paid (${formatAmount(sumAmount(paidAtp))})`;
      const notAts = allAtp.filter(p => overviewAtpSource(p) !== 'ats');
      const contractCount = notAts.filter(p => overviewAtpSource(p) === 'contract').length;
      listEl.innerHTML = (shown.length ? shown.map(({ ats, kids }) => {
        const live = atpsOf(ats).filter(p => bucketOf(p) !== 'rejected');
        const raised = sumAmount(live);
        const paid = sumAmount(live.filter(p => bucketOf(p) === 'paid'));
        const summary = (bucketOf(ats) === 'approved' || bucketOf(ats) === 'paid') && atpsOf(ats).length
          ? `<p class="muted" style="margin:4px 0;font-size:0.8rem;">Approved ${formatAmount(ats.Amount)} · payment requests raised ${formatAmount(raised)} · paid ${formatAmount(paid)}${raised > (Number(ats.Amount) || 0) ? ' <span style="color:#b3261e;">· ⚠️ exceeds approved spend</span>' : ''}</p>` : '';
        return `<div style="margin-bottom:12px;">
          ${itemHtml(ats)}
          ${summary}
          ${kids.length ? `<div style="margin-left:4px;"><p class="muted" style="margin:6px 0 0 14px;font-size:0.8rem;">💵 Payment requests against ${escapeHtml(ats.RequestID)}</p>${kids.map(k => itemHtml(k, { nested: true })).join('')}</div>` : ''}
        </div>`;
      }).join('') : `<p class="muted">Nothing matches the current filter.</p>`) +
        (notAts.length ? `<p class="muted" style="margin-top:14px;">💵 ${notAts.length} payment request${notAts.length === 1 ? '' : 's'} aren't tied to an ATS (${contractCount} against contracts, ${notAts.length - contractCount} salaries / utilities / other). <a href="#" id="ov-to-atp">See them in the ATP view →</a></p>` : '');
      const link = listEl.querySelector('#ov-to-atp');
      if (link) link.addEventListener('click', (e) => { e.preventDefault(); overviewMode = 'atp'; drawChips(); drawList(); });
    }

    function drawAtpView(listEl, totalsEl) {
      const live = allAtp.filter(p => bucketOf(p) !== 'rejected');
      const paid = allAtp.filter(p => bucketOf(p) === 'paid');
      totalsEl.textContent = `${allAtp.length} payment requests · ${formatAmount(sumAmount(live))} raised (excl. rejected/withdrawn) · ${paid.length} paid (${formatAmount(sumAmount(paid))})`;
      const filtered = allAtp.filter(matches);
      if (!filtered.length) { listEl.innerHTML = `<p class="muted">Nothing matches the current filter.</p>`; return; }
      const group = (list, keyFn, titleFn) => {
        const map = new Map();
        list.forEach(p => { const k = keyFn(p); if (!map.has(k)) map.set(k, []); map.get(k).push(p); });
        return [...map.entries()].map(([k, items]) => ({ key: k, title: titleFn(k, items), items }));
      };
      const section = (icon, title, list, subgroups) => {
        if (!list.length) return '';
        return `<details open style="margin-bottom:14px;">
          <summary style="cursor:pointer;font-weight:700;color:var(--mvoa-blue);margin-bottom:6px;">${icon} ${title} <span class="muted" style="font-weight:400;">· ${list.length} · ${formatAmount(sumAmount(list))}</span></summary>
          ${subgroups.map(g => `
            <details open style="margin:6px 0 6px 8px;">
              <summary style="cursor:pointer;font-weight:600;">${g.title} <span class="muted" style="font-weight:400;">· ${g.items.length} · ${formatAmount(sumAmount(g.items))}</span></summary>
              ${g.items.map(p => itemHtml(p, { showRef: g.showRef })).join('')}
            </details>`).join('')}
        </details>`;
      };
      const atsList = filtered.filter(p => overviewAtpSource(p) === 'ats');
      const conList = filtered.filter(p => overviewAtpSource(p) === 'contract');
      const othList = filtered.filter(p => overviewAtpSource(p) === 'other');
      const atsGroups = group(atsList, p => p.LinkedSpendRequestID, (id) => {
        const a = requestsCache.find(x => x.RequestID === id);
        return `${escapeHtml(id)}${a ? ' — ' + escapeHtml(a.Category) + (a.Vendor ? ' — ' + escapeHtml(a.Vendor) : '') + ' (' + formatAmount(a.Amount) + ')' : ''}`;
      });
      const conGroups = group(conList, p => p.ContractID, (id) => {
        const c = contractFor(id);
        return c ? `${escapeHtml(c.Vendor)} — ${escapeHtml(c.Nature || c.Category)} (${escapeHtml(id)})` : `Contract ${escapeHtml(id)} (not found)`;
      });
      const othGroups = group(othList, p => p.Category || 'Other', (cat) => escapeHtml(cat));
      listEl.innerHTML =
        section('📋', 'Against an Approval to Spend', atsList, atsGroups) +
        section('📄', 'Against a Contract', conList, conGroups) +
        section('🧾', 'Salaries, utilities &amp; other (no ATS or contract)', othList, othGroups);
    }

    body.querySelector('#ov-search').addEventListener('input', (e) => {
      overviewSearch = e.target.value;
      drawList();
    });
    body.querySelectorAll('.ov-mode-btn').forEach(btn => btn.addEventListener('click', () => {
      overviewMode = btn.dataset.mode;
      drawChips(); drawList();
    }));
    drawChips();
    drawList();
  }

  async function renderApprovedAtsList(body, container) {
    const list = requestsCache.filter(r => r.RequestType !== 'PaymentRequest' && r.Status === 'Approved')
      .sort(compareRequestedDesc);
    if (!list.length) {
      body.innerHTML = `<p class="muted">No Approval-to-Spend requests have been fully approved yet.</p>`;
      return;
    }
    body.innerHTML = `<p class="muted">Loading current status…</p>`;
    let allApprovals = [];
    let allNotes = [];
    try {
      const [approvalRows, noteRows] = await Promise.all([
        MVOA.sheetsRead(TAB_APPROVALS),
        MVOA.sheetsRead(TAB_NOTES)
      ]);
      allApprovals = approvalRows.slice(1).map((r, i) => rowToObj(APPROVAL_COLS, r, i + 2));
      allNotes = noteRows.slice(1).map((r, i) => rowToObj(NOTE_COLS, r, i + 2));
    } catch (e) { /* fall back to coarse status below if this fails */ }

    const closedCount = list.filter(isAtsDisabled).length;
    body.innerHTML = `
      <p class="muted" style="margin:0 0 10px;">${list.length} approved${closedCount ? ` · ${closedCount} 🔒 closed` : ''}</p>
      ${list.map(r => {
        const approvals = allApprovals.filter(a => a.RequestID === r.RequestID);
        const noteCount = allNotes.filter(n => n.RequestID === r.RequestID).length;
        let badge;
        try {
          badge = stageBadgeHtml(r, approvals);
        } catch (e) {
          badge = displayStatus(r);
        }
        return `
        <div class="mvoa-list-item" data-request-id="${escapeHtml(r.RequestID)}">
          <div class="mvoa-row fin-ats-trail-toggle" data-request-id="${escapeHtml(r.RequestID)}" style="cursor:pointer;">
            <strong>${escapeHtml(r.RequestID)} · ${escapeHtml(r.Category)} — ${formatAmount(r.Amount)}</strong>
            ${badge}
          </div>
          ${r.Vendor ? `<p class="muted" style="margin:4px 0;">To: ${escapeHtml(r.Vendor)}</p>` : ''}
          <p class="muted" style="margin:4px 0;font-size:0.8rem;">By ${escapeHtml(r.RequestedBy)} · Submitted ${formatDate(r.RequestedDate)}</p>
          ${hasUnreadNote(r, noteCount) ? `<p style="margin:4px 0;color:#b3261e;font-weight:600;">🆕 New note</p>` : ''}
          <div style="display:flex;gap:8px;flex-wrap:wrap;margin-top:6px;">
            <button class="fin-ats-trail-toggle-btn btn-secondary" data-request-id="${escapeHtml(r.RequestID)}" style="font-size:0.8rem;padding:4px 10px;">🔍 View Details</button>
            ${notesButtonHtml(r, noteCount, 'fin-ats-notes-toggle', `data-request-id="${escapeHtml(r.RequestID)}"`)}
            ${disableAtsButtonHtml(r)}
          </div>
          <div class="fin-ats-trail-body hidden" data-request-id="${escapeHtml(r.RequestID)}"></div>
          <div class="fin-ats-notes-body hidden" data-request-id="${escapeHtml(r.RequestID)}"></div>
        </div>`;
      }).join('')}
    `;

    async function toggleTrail(id) {
      const trailBody = body.querySelector(`.fin-ats-trail-body[data-request-id="${id}"]`);
      const isHidden = trailBody.classList.contains('hidden');
      if (!isHidden) { trailBody.classList.add('hidden'); return; }
      trailBody.classList.remove('hidden');
      const r = list.find(x => x.RequestID === id);
      const approvals = allApprovals.filter(a => a.RequestID === id);
      trailBody.innerHTML = `<p class="muted">Loading…</p>`;
      try {
        trailBody.innerHTML = await renderRequestTrailHtml(r, approvals);
      } catch (e) {
        trailBody.innerHTML = `<p class="error-text">Could not load the full trail: ${escapeHtml(e.message)}</p>`;
      }
    }
    body.querySelectorAll('.fin-ats-trail-toggle, .fin-ats-trail-toggle-btn').forEach(el => {
      el.addEventListener('click', () => toggleTrail(el.dataset.requestId));
    });

    body.querySelectorAll('.fin-ats-notes-toggle').forEach(btn => {
      btn.addEventListener('click', async () => {
        const id = btn.dataset.requestId;
        const notesBody = body.querySelector(`.fin-ats-notes-body[data-request-id="${id}"]`);
        const isHidden = notesBody.classList.contains('hidden');
        if (!isHidden) { notesBody.classList.add('hidden'); btn.textContent = '💬 Notes'; return; }
        notesBody.classList.remove('hidden');
        await renderNotesThread(notesBody, id, btn, !isViewingAs(), container);
      });
    });

    body.querySelectorAll('.fin-disable-ats-toggle').forEach(btn => {
      btn.addEventListener('click', () => toggleDisableAts(btn.dataset.requestId, container));
    });
  }

  // ───────────────────────────────────────────────────────────
  // APPROVAL QUEUE
  // ───────────────────────────────────────────────────────────
  async function renderQueue(body, container, filterMode) {
    // Uses the same queueCardsCache the nav-tab count reads (refreshed in
    // loadAll) so the count and this list can never disagree — see the
    // comment in loadAll for the bug this fixes. filterMode ('spend' |
    // 'payment') scopes this to whichever group's tab it was opened
    // from, since Approval Queue's underlying data spans both.
    const cards = !filterMode ? queueCardsCache
      : filterMode === 'spend' ? queueCardsCache.filter(c => c.req.RequestType !== 'PaymentRequest')
      : queueCardsCache.filter(c => c.req.RequestType === 'PaymentRequest');

    body.innerHTML = `
      <h3 style="color:var(--mvoa-blue);margin:0 0 8px;">Awaiting your action</h3>
      ${cards.length ? '' : '<p class="muted">Nothing waiting on you right now.</p>'}
      <div id="fin-queue-cards"></div>
      <p class="muted" style="margin-top:16px;">Once a request is fully approved, its actual payment release (Expense Sheet entry → Treasurer review → Disbursement Officer) happens in the <strong>₹ Payments</strong> tab, not here.</p>
    `;

    let allNotes = [];
    try {
      const noteRows = await MVOA.sheetsRead(TAB_NOTES);
      allNotes = noteRows.slice(1).map((r, i) => rowToObj(NOTE_COLS, r, i + 2));
    } catch (e) { /* notes flag just won't show if this fails, non-critical */ }

    const cardsEl = body.querySelector('#fin-queue-cards');
    const user = effectiveUser();
    const newCards = cards.filter(c => isItemNew(c.req));
    const openCards = cards.filter(c => !isItemNew(c.req));
    cardsEl.innerHTML = newCards.map(({ req, state }) =>
      newItemCardHtml(req, `<p class="muted" style="margin:4px 0;">${escapeHtml(state.stage)} approval${req.Vendor ? ' · To: ' + escapeHtml(req.Vendor) : ''}</p>${paymentReferenceLineHtml(req)}`)
    ).join('');
    wireNewItemCards(cardsEl, () => render(container));

    openCards.forEach(({ req, state, approvals }) => {
      const noteCount = allNotes.filter(n => n.RequestID === req.RequestID).length;
      // A stage can require MORE THAN ONE approver at once (e.g.
      // Administrative = "Secretary & President" — an AND requirement,
      // not either/or). Bug found in testing: after one of the two
      // approves, the stage correctly stays put awaiting the other, but
      // eligibility for the Approve button doesn't exclude someone who's
      // already voted — so that person sees the exact same card again
      // and clicking Approve a second time looks like nothing happened
      // (it's actually just recording a redundant duplicate vote). Now
      // shown as a clear "you already approved, waiting on X" notice
      // instead of a live Approve button once this user has a recorded
      // Approved decision at the CURRENT stage.
      const alreadyVoted = !!(state.stage && approvals.some(a => a.Stage === state.stage && a.Decision === 'Approved' && a.ApproverName === user.name));
      // Send Back was removed per explicit instruction (Sept 2026 —
      // "as these transactions are not too many, better we remove the
      // send back option and keep only approve or reject"). Every
      // approval stage now only ever offers Approve or Reject — no
      // partial "kick it back one level" option. A requester who also
      // holds an approving role can still Approve or Reject their own
      // request (an accepted small-org pattern elsewhere in this
      // module), so isOwnRequest no longer needs to gate anything here.
      // NOTE: walkStageChain/walkAtsStageChain/computePaymentRequestState
      // still know how to interpret a HISTORICAL 'SentBack' approval row
      // (e.g. any request already sent back before this change shipped)
      // — that logic was deliberately left in place so those in-flight
      // requests keep resolving correctly; only the buttons that could
      // CREATE a new SentBack decision were removed.
      const div = document.createElement('div');
      div.className = 'mvoa-list-item';
      div.innerHTML = `
        <div class="mvoa-row">
          <strong>${escapeHtml(req.Category)} — ${formatAmount(req.Amount)}</strong>
          <span class="mvoa-badge" style="color:#185fa5;background:#e6f1fb;">${escapeHtml(state.stage)} approval</span>
        </div>
        ${req.OriginalAmount && Number(req.OriginalAmount) !== Number(req.Amount) ? `<p class="muted" style="margin:2px 0 4px;font-size:0.78rem;">✏️ Originally requested at ${formatAmount(req.OriginalAmount)} — revised at an earlier stage.</p>` : ''}
        ${req.Vendor ? `<p class="muted" style="margin:4px 0;">To: ${escapeHtml(req.Vendor)}</p>` : ''}
        ${req.Description ? `<p class="muted" style="margin:4px 0;">${escapeHtml(req.Description)}</p>` : ''}
        <p class="muted" style="margin:4px 0;font-size:0.8rem;">By ${escapeHtml(req.RequestedBy)} · ${formatDate(req.RequestedDate)}</p>
        ${alreadyVoted ? `<p style="margin:4px 0;color:green;font-size:0.85rem;">✅ You've already approved this stage — waiting on the other required approver before it moves on.</p>` : ''}
        ${paymentReferenceLineHtml(req)}
        ${attachmentLinksHtml(req)}
        ${state.stage === 'EC' ? `<p class="muted" style="margin:4px 0;font-size:0.8rem;">${state.ecCount} of ${state.quorum} EC approvals so far</p>` : ''}
        ${hasUnreadNote(req, noteCount) ? `<p style="margin:4px 0;color:#b3261e;font-weight:600;">🆕 New note</p>` : ''}
        ${!currentSectionCanEdit ? `<p class="muted" style="margin:6px 0;font-size:0.8rem;">👁️ Read only — you can't approve or reject.</p>` : ''}
        <div style="margin-top:8px;display:flex;gap:8px;flex-wrap:wrap;">
          ${!currentSectionCanEdit ? '' : alreadyVoted ? '' : `<button class="btn-primary fin-approve-btn" data-request-id="${escapeHtml(req.RequestID)}" data-stage="${escapeHtml(state.stage)}" style="margin:0;">Approve</button>`}
          ${!currentSectionCanEdit ? '' : alreadyVoted ? '' : `<button class="btn-secondary fin-approve-modify-btn" data-request-id="${escapeHtml(req.RequestID)}" data-stage="${escapeHtml(state.stage)}" style="margin:0;">✏️ Approve (modify amount)</button>`}
          ${currentSectionCanEdit && state.stage !== 'AGM' ? `<button class="btn-secondary fin-reject-btn" data-request-id="${escapeHtml(req.RequestID)}" data-stage="${escapeHtml(state.stage)}" style="margin:0;">Reject</button>` : ''}
          ${notesButtonHtml(req, noteCount, 'fin-queue-notes-toggle', `data-request-id="${escapeHtml(req.RequestID)}"`)}
        </div>
        <p class="error-text fin-queue-error" data-request-id="${escapeHtml(req.RequestID)}" style="min-height:1em;margin-top:4px;"></p>
        <div class="fin-queue-notes-body hidden" data-request-id="${escapeHtml(req.RequestID)}"></div>
      `;
      cardsEl.appendChild(div);
    });

    // Bug found in testing: an AND-group stage (e.g. "Secretary &
    // President") stays put after only one of the two approves, so the
    // card can still be showing a live Approve button at the exact moment
    // the click is registered — a fast double-click (or a second click
    // fired before the first one's async round-trip finishes and
    // re-renders the queue) posted the SAME person's approval twice.
    // Harmless to the final outcome (the stage engine only needs one
    // qualifying approval per group — a duplicate for an already-satisfied
    // group changes nothing) but it's a confusing duplicate log entry and
    // pure waste. Uses the shared runOnce() (defined near formatAmount, so
    // every submission button in this module gets the same spinner/busy
    // treatment) — it disables the clicked button immediately, before the
    // async decide() call even starts, and only re-enables it if decide()
    // left the DOM alone — which is exactly what happens on failure (the
    // catch block in decide() never calls render()); on success, decide()
    // calls render(container), which rebuilds this whole card from fresh
    // data and detaches this exact button node, so there's nothing to
    // re-enable — a genuinely new button (or none, per the fresh
    // "alreadyVoted" state) takes its place.
    cardsEl.querySelectorAll('.fin-approve-btn').forEach(btn => {
      btn.addEventListener('click', () => runOnce(btn, 'Approving…', () => decide(btn.dataset.requestId, btn.dataset.stage, 'Approved', container)));
    });
    cardsEl.querySelectorAll('.fin-approve-modify-btn').forEach(btn => {
      btn.addEventListener('click', () => openModifyAmountDialog(btn.dataset.requestId, btn.dataset.stage, container));
    });
    cardsEl.querySelectorAll('.fin-reject-btn').forEach(btn => {
      btn.addEventListener('click', () => {
        const comment = prompt('Reason for rejecting (required):');
        if (comment && comment.trim()) runOnce(btn, 'Rejecting…', () => decide(btn.dataset.requestId, btn.dataset.stage, 'Rejected', container, comment.trim()));
      });
    });
    cardsEl.querySelectorAll('.fin-queue-notes-toggle').forEach(btn => {
      btn.addEventListener('click', async () => {
        const id = btn.dataset.requestId;
        const notesBody = cardsEl.querySelector(`.fin-queue-notes-body[data-request-id="${id}"]`);
        const isHidden = notesBody.classList.contains('hidden');
        if (!isHidden) { notesBody.classList.add('hidden'); btn.textContent = '💬 Ask a question'; return; }
        notesBody.classList.remove('hidden');
        await renderNotesThread(notesBody, id, btn, !isViewingAs(), container);
      });
    });
  }

  // ─── "Approve with modified amount" (ADDED Sept 2026) ───────────
  // A separate dialog rather than folding into the plain Approve button —
  // the two are meant to feel like genuinely distinct actions (a silent
  // approval vs. a deliberate, rationale-required revision), not one
  // button with a hidden extra step. Reuses the ops-qr-modal/ops-qr-box
  // classes already used elsewhere in this module (openExpenseEntryDialog
  // etc.) for visual consistency.
  function openModifyAmountDialog(requestId, stage, container) {
    const req = requestsCache.find(r => r.RequestID === requestId);
    if (!req) return;
    const currentAmount = Number(req.Amount) || 0;

    // Same two context sources paymentReferenceLineHtml / the New Payment
    // Request preview already surface elsewhere — shown here too so the
    // approver isn't picking a new figure blind.
    let contextHtml = '';
    if (req.RequestType === 'PaymentRequest' && req.LinkedSpendRequestID) {
      const ats = requestsCache.find(r => r.RequestID === req.LinkedSpendRequestID);
      if (ats) {
        const committedElsewhere = totalPaymentsAgainstSpend(ats.RequestID, req.RequestID);
        contextHtml = `<p class="muted" style="margin:4px 0;">🔗 Linked Approval to Spend (${escapeHtml(ats.RequestID)}): <strong>${formatAmount(ats.Amount)}</strong>${committedElsewhere > 0 ? ` — already committed by other payment request(s): <strong>${formatAmount(committedElsewhere)}</strong>` : ''}</p>`;
      }
    } else if (req.Category !== 'Petty Cash') {
      const fy = currentFY();
      const info = budgetInfoFor(req.Category, fy);
      contextHtml = info
        ? `<p class="muted" style="margin:4px 0;">Budget Available (FY ${escapeHtml(fy)}): <strong>${formatAmount(info.available)}</strong> of ${formatAmount(info.total)}</p>`
        : `<p class="muted" style="margin:4px 0;">No budget line set up yet for "${escapeHtml(req.Category)}" in FY ${escapeHtml(fy)}.</p>`;
    }

    const modal = document.createElement('div');
    modal.className = 'ops-qr-modal';
    modal.innerHTML = `
      <div class="ops-qr-box" style="width:min(480px,96vw);max-width:none;text-align:left;">
        <button id="fin-modify-close-top" class="btn-secondary" style="float:right;">✕ Close</button>
        <h3 style="margin-top:0;">Approve with Modified Amount</h3>
        <p class="muted" style="margin:0 0 8px;">${escapeHtml(req.Category)}${req.Vendor ? ' — ' + escapeHtml(req.Vendor) : ''} · ${escapeHtml(stage)} stage</p>
        <p style="margin:4px 0;">Currently requested: <strong>${formatAmount(currentAmount)}</strong></p>
        ${contextHtml}
        <label>New Amount (₹)
          <input id="fin-modify-amount" type="number" min="0" step="1" value="${currentAmount}" style="-moz-appearance:textfield;" onwheel="this.blur()">
        </label>
        <label>Rationale for the change (required)
          <textarea id="fin-modify-reason" rows="3" placeholder="Why is this being approved at a different amount?"></textarea>
        </label>
        <p class="error-text" id="fin-modify-error" style="min-height:1em;"></p>
        <div class="mvoa-row" style="margin-top:10px;">
          <button id="fin-modify-confirm" class="btn-primary">Confirm Approval</button>
          <button id="fin-modify-cancel" class="btn-secondary">Cancel</button>
        </div>
      </div>
    `;
    document.body.appendChild(modal);
    const close = () => modal.remove();
    modal.querySelector('#fin-modify-close-top').addEventListener('click', close);
    modal.querySelector('#fin-modify-cancel').addEventListener('click', close);
    const confirmBtn = modal.querySelector('#fin-modify-confirm');
    confirmBtn.addEventListener('click', () => {
      const errEl = modal.querySelector('#fin-modify-error');
      errEl.textContent = '';
      const newAmount = Number(modal.querySelector('#fin-modify-amount').value);
      const reason = modal.querySelector('#fin-modify-reason').value.trim();
      if (!Number.isFinite(newAmount) || newAmount < 0) { errEl.textContent = 'Enter a valid amount.'; return; }
      if (newAmount === currentAmount) { errEl.textContent = 'Enter an amount different from the current one — or use the plain Approve button instead.'; return; }
      if (!reason) { errEl.textContent = 'Please enter a rationale for the change.'; return; }
      runOnce(confirmBtn, 'Approving…', async () => {
        await decide(requestId, stage, 'Approved', container, reason, { newAmount });
        // decide() never rethrows — it catches its own errors and writes
        // them into the underlying queue card's error paragraph instead
        // (same pattern Reject already relies on). Check that element
        // rather than assuming success: render(container) only runs on
        // decide()'s success path, so a failure leaves the ORIGINAL card
        // (and its now-populated error text) still in the DOM behind this
        // modal — copy it here and keep the modal open instead of losing
        // it once this closes.
        const queueErrEl = document.querySelector(`.fin-queue-error[data-request-id="${requestId}"]`);
        if (queueErrEl && queueErrEl.textContent) { errEl.textContent = queueErrEl.textContent; return; }
        close();
      });
    });
  }

  function attachmentLinksHtml(r) {
    const urls = [r.AttachmentURL_1, r.AttachmentURL_2, r.AttachmentURL_3, r.AttachmentURL_4];
    const links = urls.filter(Boolean).map((url, i) => `<a href="${url}" target="_blank" rel="noopener">📎 Attachment ${i + 1}</a>`).join(' · ');
    // On Line Procurement (or any ProcuredByDisbursement category) never
    // has a vendor invoice among AttachmentURL_1-3 — at submission time
    // only the written Rationale is required, no file. The real invoice
    // only exists once the Disbursement Officer buys the item and attaches
    // it via submitProcurement(), landing in ProcurementInvoiceURL instead.
    // Bug found in testing: the Treasurer's "Awaiting your review" card
    // read this function and, finding AttachmentURL_1-3 all blank, told
    // the Treasurer "No attachments were submitted" — even though the
    // actual invoice the Accountant used to prepare the Expense Sheet
    // entry existed and just wasn't being surfaced here. Since every
    // caller of attachmentLinksHtml() ultimately wants "show me whatever
    // proof-of-purchase exists for this request", folding it in here (once)
    // fixes the Treasurer view and every other attachment listing at once,
    // rather than patching each call site separately.
    const procurementLink = r.ProcurementInvoiceURL
      ? `<a href="${r.ProcurementInvoiceURL}" target="_blank" rel="noopener">🧾 Vendor Invoice (Disbursement Officer)</a>` : '';
    // ADDED Oct 2026 — see requiresEcNote's comment: this is the Admin/
    // Financial approver's only way to actually see the EC approval this
    // category required, since there's no live EC stage left for them to
    // encounter it through. Surfaced through the same chokepoint every
    // other attachment link already goes through, so it reaches every
    // approver-facing card (Approval Queue, My Approvals trail, My
    // Requests) with no separate wiring per view.
    const ecNoteLink = r.ECApprovalNoteURL
      ? `<a href="${r.ECApprovalNoteURL}" target="_blank" rel="noopener">📋 EC Approval Note</a>` : '';
    const all = [links, ecNoteLink, procurementLink].filter(Boolean).join(' · ');
    return all ? `<p class="muted" style="font-size:0.8rem;">${all}</p>` : '';
  }

  // The linked Contract or Approval-to-Spend reference for a Payment
  // Request — shown wherever an approver or the requester reviews one, so
  // "does this payment actually have an approval to spend behind it?" is
  // visible instead of silently stored (ContractID/LinkedSpendRequestID
  // used to be write-only). A payment with neither is flagged, not
  // blocked — legacy agreements and Salaries/Utility/Petty Cash payments
  // legitimately have no such reference.
  function paymentReferenceLineHtml(req) {
    if (req.RequestType !== 'PaymentRequest') return '';
    if (req.ContractID) {
      const c = contractsCache.find(x => x.ContractID === req.ContractID);
      if (c) {
        return `<p style="margin:4px 0;font-size:0.8rem;">🔗 Contract: <strong>${escapeHtml(c.Vendor)}</strong> — ${escapeHtml(c.Nature || c.Category)} (${escapeHtml(c.ContractID)})${c.ApprovedRequestID ? ` — Approval to Spend: <strong>${escapeHtml(c.ApprovedRequestID)}</strong>` : ` — <span style="color:#b8860b;">legacy agreement, no system Approval to Spend on file</span>`}</p>`;
      }
    }
    if (req.LinkedSpendRequestID) {
      const r = requestsCache.find(x => x.RequestID === req.LinkedSpendRequestID);
      // Cumulative across EVERY payment request linked to this same ATS
      // (see totalPaymentsAgainstSpend) — not just this one's own amount.
      // Every payment request tied to an over-limit ATS shows the SAME
      // total and the SAME flag here, regardless of which one happened to
      // push it over — that's deliberate: the overage is a property of
      // the approval as a whole, not of whichever payment came last.
      const cumulativeTotal = r ? totalPaymentsAgainstSpend(r.RequestID, req.RequestID) + (Number(req.Amount) || 0) : 0;
      const overAmount = r && cumulativeTotal > (Number(r.Amount) || 0);
      return `<p style="margin:4px 0;font-size:0.8rem;">🔗 Approval to Spend: <strong>${escapeHtml(req.LinkedSpendRequestID)}</strong>${r ? ` — ${escapeHtml(r.Category)} — ${escapeHtml(r.Vendor || '')} — ${formatAmount(r.Amount)} (approved ${formatDate(r.RequestedDate)})` : ''}</p>${
        overAmount ? `<p style="margin:4px 0;font-size:0.8rem;color:#b3261e;">⚠️ Payments against this approval now total ${formatAmount(cumulativeTotal)}, exceeding the approved spend (${formatAmount(r.Amount)})${req.OverageJustification ? ` — <strong>Justification:</strong> ${escapeHtml(req.OverageJustification)}` : ' — no justification on file.'}</p>` : ''
      }`;
    }
    return `<p style="margin:4px 0;font-size:0.8rem;color:#b3261e;">⚠️ No linked Contract or Approval to Spend on file.</p>`;
  }

  // Picks the right stage engine by RequestType — Schedule A/B/C spend
  // requests vs Schedule D Payment Requests use genuinely different
  // engines (see computePaymentRequestState comment).
  function computeAnyRequestState(req, approvals) {
    return req.RequestType === 'PaymentRequest' ? computePaymentRequestState(req, approvals) : computeRequestState(req, approvals);
  }

  // ADDED Sept 2026 — amountChange (optional, 6th param): {newAmount}, only
  // meaningful when decision === 'Approved'. See REQUEST_COLS/APPROVAL_COLS
  // comments for the schema this writes. The approver's rationale for the
  // change travels in as `comment` (the same param a Rejection reason
  // already uses) — a decision never needs both at once.
  async function decide(requestId, stage, decision, container, comment, amountChange) {
    const user = MVOA.getUser();
    const errEl = document.querySelector(`.fin-queue-error[data-request-id="${requestId}"]`);
    let justApprovedForContractPrompt = null;
    try {
      const req = requestsCache.find(r => r.RequestID === requestId);
      // ADDED Oct 2026 — the requester's own Withdraw action (see
      // cancelRequest) sets Status to 'Cancelled', which already drops the
      // request out of computeQueueCards' pending list (Status !==
      // 'PendingApproval') so it won't be offered to anyone who hasn't
      // acted yet. This is the belt-and-suspenders backstop for a stale
      // queue card someone was already looking at before the withdrawal
      // happened, the same way the SentBack check right below guards
      // against a stale page.
      if (req && req.Status === 'Cancelled') {
        if (errEl) errEl.textContent = 'This request was withdrawn by the requester — no further action is possible.';
        await loadAll(true);
        render(container);
        return;
      }
      // Server-side (well, function-side) backstop for the same rule the
      // Approval Queue UI already enforces by hiding the button — belt and
      // suspenders, since the UI check alone can't be trusted against a
      // stale page. See the Approval Queue card's isOwnRequest comment for
      // why: a requester sending their own request back can leave it
      // permanently waiting on themselves to resubmit to themselves.
      if (decision === 'SentBack' && req && req.RequestedBy === user.name) {
        if (errEl) errEl.textContent = "Send Back isn't available on your own request — Approve or Reject instead.";
        return;
      }
      const priorApprovals = await loadApprovalsFor(requestId, true); // BEFORE this decision is appended, for stage comparison below
      const priorState = computeAnyRequestState(req, priorApprovals);

      // ADDED Oct 2026 — real guard against the SAME approver's SAME
      // decision at the SAME stage getting logged twice. Previously
      // nothing here checked that; the Approval Queue's "alreadyVoted"
      // (see newItemCardHtml) only hides the button client-side, and a
      // second click fired before the first round-trip finishes and
      // re-renders the queue — the exact scenario a comment near that
      // button wiring already describes — sailed straight through and
      // appended a second FinanceApprovals row every time. Scoped to
      // priorState.stage === stage (the CURRENT stage only, loaded fresh
      // above) rather than this request's whole history, so a legitimate
      // repeat decision after a Reject + Resubmit cycle (which walks the
      // stage pointer back to the start) is never blocked — only a true
      // duplicate of the decision this exact approver already recorded
      // for THIS pass through THIS stage. Not a perfect lock (two calls
      // racing within the same instant could still both read "no prior
      // decision yet" before either write lands) but it closes the
      // realistic case: a reload, a second tab, or a slow network
      // reattempt a few seconds apart.
      const alreadyLogged = priorState.stage === stage &&
        priorApprovals.some(a => a.Stage === stage && a.Decision === decision && a.ApproverName === user.name);
      if (alreadyLogged) {
        if (errEl) errEl.textContent = `You already recorded this exact decision (${decision}) at the ${stage} stage — not logged again.`;
        await loadAll(true);
        render(container);
        return;
      }

      // isAmountChange guards against a no-op "change" (same figure
      // re-submitted) so a plain Approve never gets misrecorded as a
      // revision — AmountModified should mean something actually changed.
      const isAmountChange = decision === 'Approved' && amountChange &&
        Number.isFinite(Number(amountChange.newAmount)) && Number(amountChange.newAmount) >= 0 &&
        Number(amountChange.newAmount) !== (Number(req.Amount) || 0);

      const approvalId = await nextApprovalId();
      const row = {
        ApprovalID: approvalId, RequestID: requestId, ApproverName: user.name, ApproverRole: user.role || '',
        Stage: stage, Decision: decision, Comment: comment || '', Timestamp: new Date().toISOString(),
        AmountAtDecision: req.Amount, AmountModified: isAmountChange ? 'TRUE' : '',
        ModifiedAmount: isAmountChange ? amountChange.newAmount : ''
      };
      await MVOA.sheetsAppend(TAB_APPROVALS, objToRow(APPROVAL_COLS, row));

      // The amount-change side effect is orthogonal to which stage-
      // progression branch runs below (a revision can happen on ANY
      // approving decision — mid-AND-group, stage-advancing, or the final
      // approval that closes the chain) — merged into every branch's own
      // update object rather than duplicated per-branch. Every later
      // reader of Amount (budget consumption, ATS running totals, stage
      // badges, the next approver's own queue card) reads it live off the
      // request, so this is the ONLY place that needs to change for all
      // of those to pick up the revised figure automatically.
      const amountFields = isAmountChange ? {
        Amount: amountChange.newAmount,
        // Only ever set ONCE — the very first time this request's amount
        // is ever revised, at whatever Amount it held then. A SECOND
        // revision (at a later stage) must NOT overwrite it with the
        // in-between figure, or the permanent "originally requested"
        // record would silently drift with every edit.
        OriginalAmount: req.OriginalAmount || req.Amount
      } : {};

      let resultingStatus = req.Status;
      const now = new Date().toISOString();
      if (decision === 'Rejected') {
        const updated = Object.assign({}, req, { Status: 'Rejected', ClosedDate: now, ClosedBy: user.name, StageEnteredAt: now, StageOpenedAt: '' });
        await MVOA.sheetsUpdateRow(TAB_REQUESTS, req.rowNumber, objToRow(REQUEST_COLS, updated));
        resultingStatus = 'Rejected';
      } else {
        const freshApprovals = await loadApprovalsFor(requestId, true);
        const state = computeAnyRequestState(req, freshApprovals);
        if (state.fullyApproved) {
          // Now entering the payment-release chain — DisbursementStage
          // starts blank (Accountant's "needs an Expense Sheet entry"
          // queue) UNLESS this category is flagged ProcuredByDisbursement
          // (e.g. "Online Purchase"), in which case it routes to the
          // Disbursement Officer's "awaiting purchase" queue instead —
          // see disbursementStageOnApproval. Never applies to a Payment
          // Request (no RuleID/rulesCache row to match), so ruleForRequest
          // harmlessly returns {} for those and this is a no-op.
          const updated = Object.assign({}, req, amountFields, { Status: 'Approved', ECApprovalCount: state.ecCount, StageEnteredAt: now, StageOpenedAt: '', DisbursementStage: disbursementStageOnApproval(ruleForRequest(req)) });
          await MVOA.sheetsUpdateRow(TAB_REQUESTS, req.rowNumber, objToRow(REQUEST_COLS, updated));
          resultingStatus = 'Approved';
          // Offer to register this as a contract so future payments can
          // reference it (Schedule B/C annual agreements) — skipped for
          // Payment Requests (nothing new to register, they pay AGAINST
          // an existing agreement) and Petty Cash (its own dedicated
          // float mechanism, no contract concept). Deliberately asked for
          // every OTHER approval rather than trying to guess which
          // categories are "recurring commitments" vs one-time
          // purchases — a one-time buy just gets a quick Cancel.
          if (req.RequestType !== 'PaymentRequest' && req.Category !== 'Petty Cash') {
            justApprovedForContractPrompt = { Category: req.Category, Vendor: req.Vendor, RequestID: req.RequestID };
          }
        } else if (state.stage === priorState.stage) {
          // Still the same stage — either an EC vote toward quorum, or one
          // half of an AND group (e.g. "Secretary & President") just signed
          // off while the other hasn't yet. Not a stage change, so
          // StageEnteredAt is left alone — the still-pending approver
          // already knew about this one.
          const updated = Object.assign({}, req, amountFields, { ECApprovalCount: state.ecCount });
          await MVOA.sheetsUpdateRow(TAB_REQUESTS, req.rowNumber, objToRow(REQUEST_COLS, updated));
          resultingStatus = state.stage === 'EC' ? `PendingApproval (${state.ecCount}/${state.quorum} EC)` : `PendingApproval (${state.stage})`;
        } else {
          // Moved on to a genuinely new stage (Administrative→Financial,
          // Financial→EC, EC→AGM) — this is exactly what the 🆕 New
          // indicator for the next approver is keyed off.
          const updated = Object.assign({}, req, amountFields, { StageEnteredAt: now, StageOpenedAt: '' });
          await MVOA.sheetsUpdateRow(TAB_REQUESTS, req.rowNumber, objToRow(REQUEST_COLS, updated));
          resultingStatus = `PendingApproval (next: ${state.stage})`;
        }
      }
      await MVOA.logAudit({ module: 'Finance', requestId, eventType: `${stage} ${decision}${isAmountChange ? ' (amount revised)' : ''}`, comment: comment || '', statusAfter: resultingStatus });
      await loadAll(true);
      render(container);
      if (justApprovedForContractPrompt) {
        const p = justApprovedForContractPrompt;
        const wantsContract = confirm(`"${p.Category}" for ${p.Vendor || 'this vendor'} is now fully approved. Register it as a contract so future payments can reference it? (Choose Cancel for a one-time purchase.)`);
        if (wantsContract) {
          contractFormPrefill = { Category: p.Category, Vendor: p.Vendor, ApprovedRequestID: p.RequestID };
          currentTopTab = 'contracts';
          currentView = 'contracts';
          contractsSubView = 'form';
          render(container);
        }
      }
    } catch (e) {
      if (errEl) errEl.textContent = 'Could not save decision: ' + e.message;
    }
  }

  // Requester's action once a request lands back at 'Initiator' (see
  // walkStageChain) — logs a Resubmitted event that moves the pointer
  // forward to the first stage again. Doesn't attempt to support
  // editing the request's fields/attachments in-place; the requester is
  // expected to have already addressed the reason (visible via the
  // Notes thread or the sent-back comment itself) before resubmitting.
  async function resubmitRequest(requestId, container, errElSelector, newDescription, newAttachments) {
    const errEl = errElSelector ? document.querySelector(errElSelector) : null;
    try {
      const req = requestsCache.find(r => r.RequestID === requestId);
      if (!req) return;
      const user = MVOA.getUser();
      // Upload any newly-added attachment(s) into whichever
      // AttachmentURL slot(s) are still empty — never overwrites an
      // existing one, only fills gaps.
      const slots = ['AttachmentURL_1', 'AttachmentURL_2', 'AttachmentURL_3', 'AttachmentURL_4'];
      const emptySlots = slots.filter(s => !req[s]);
      const uploads = (newAttachments || []).slice(0, emptySlots.length);
      const attachmentUpdates = {};
      for (let i = 0; i < uploads.length; i++) {
        const att = uploads[i];
        attachmentUpdates[emptySlots[i]] = await MVOA.uploadPhotoToDrive(att.file, `${requestId}_resubmit${i+1}_${att.name}`);
      }
      const approvalId = await nextApprovalId();
      const row = {
        ApprovalID: approvalId, RequestID: requestId, ApproverName: user.name, ApproverRole: user.role || '',
        Stage: 'Initiator', Decision: 'Resubmitted', Comment: '', Timestamp: new Date().toISOString()
      };
      await MVOA.sheetsAppend(TAB_APPROVALS, objToRow(APPROVAL_COLS, row));
      const now = new Date().toISOString();
      const updated = Object.assign({}, req,
        { StageEnteredAt: now, StageOpenedAt: '' },
        newDescription !== undefined ? { Description: newDescription } : {},
        attachmentUpdates);
      await MVOA.sheetsUpdateRow(TAB_REQUESTS, req.rowNumber, objToRow(REQUEST_COLS, updated));
      await MVOA.logAudit({ module: 'Finance', requestId, eventType: 'Resubmitted', comment: '', statusAfter: 'PendingApproval' });
      await loadAll(true);
      render(container);
    } catch (e) {
      if (errEl) errEl.textContent = 'Could not resubmit: ' + e.message;
    }
  }

  // ───────────────────────────────────────────────────────────
  // SENT BACK — items currently sitting at 'Initiator' (see
  // walkStageChain/decide's Send Back action), scoped to the current
  // user's own requests, with a Resubmit action. filterMode ('spend' |
  // 'payment') mirrors the Approval Queue split.
  // ───────────────────────────────────────────────────────────
  async function renderSentBack(body, container, filterMode) {
    const user = effectiveUser();
    body.innerHTML = `<p class="muted">Loading…</p>`;
    let allApprovals = [];
    try {
      const rows = await MVOA.sheetsRead(TAB_APPROVALS);
      allApprovals = rows.slice(1).map((r, i) => rowToObj(APPROVAL_COLS, r, i + 2));
    } catch (e) {
      body.innerHTML = `<p class="error-text">Could not load: ${escapeHtml(e.message)}</p>`;
      return;
    }
    const candidates = requestsCache.filter(r => r.RequestedBy === user.name && r.Status === 'PendingApproval')
      .filter(r => filterMode === 'spend' ? r.RequestType !== 'PaymentRequest' : r.RequestType === 'PaymentRequest');
    const sentBack = candidates.map(r => {
      const approvals = allApprovals.filter(a => a.RequestID === r.RequestID);
      const state = computeAnyRequestState(r, approvals);
      return { r, state };
    }).filter(x => x.state.stage === 'Initiator');

    if (!sentBack.length) {
      body.innerHTML = `<p class="muted">Nothing sent back to you right now.</p>`;
      return;
    }
    // Bug/gap found in testing: newly-sent-back items weren't marked
    // "New" at all — StageEnteredAt/StageOpenedAt already get reset
    // correctly on Send Back (see decide()), same shared mechanism used
    // everywhere else in this app, but this tab just wasn't USING it.
    // Now split the same way Approval Queue/Payments already do: a
    // condensed "🆕 New — tap to open" card until opened, then the full
    // edit-and-resubmit form.
    const newOnes = sentBack.filter(x => isItemNew(x.r));
    const openOnes = sentBack.filter(x => !isItemNew(x.r));
    const newCardsHtml = newOnes.map(({ r, state }) => newItemCardHtml(r,
      `<p class="muted" style="margin:4px 0;">${state.sentBackAt && state.sentBackAt.Comment ? `"${escapeHtml(state.sentBackAt.Comment)}"` : 'No reason given.'}</p>`
    )).join('');
    // Bug/gap found in testing: the previous version was a bare
    // "Resubmit" button with no way to actually act on the reason given
    // — the requester could see "need one more quotation" but had no
    // way to add it. Now shows the current Description (editable) and
    // existing attachments, with room to add more (up to the 4-slot
    // cap) before resubmitting. Doesn't support REMOVING an old
    // attachment or changing Amount/Vendor — editing those still needs
    // the Notes thread; this covers the two most common corrections
    // (clarify the description, attach one more document).
    const openCardsHtml = openOnes.map(({ r, state }) => {
      const existingAttachments = [r.AttachmentURL_1, r.AttachmentURL_2, r.AttachmentURL_3, r.AttachmentURL_4].filter(Boolean);
      if (!currentSectionCanEdit) {
        // Read Only — show the same info, but no edit fields or Resubmit
        // action; resubmitting is a write action on the request.
        return `
        <div class="mvoa-list-item" style="border:1px solid #b3261e;">
          <div class="mvoa-row">
            <strong>${escapeHtml(r.Category)} — ${formatAmount(r.Amount)}</strong>
            <span class="mvoa-badge" style="color:#b3261e;background:#fbeaea;">🔁 Sent back</span>
          </div>
          ${r.Vendor ? `<p class="muted" style="margin:4px 0;">To: ${escapeHtml(r.Vendor)}</p>` : ''}
          <p style="margin:4px 0;color:#b3261e;">${state.sentBackAt && state.sentBackAt.Comment ? `"${escapeHtml(state.sentBackAt.Comment)}"` : 'No reason given.'}</p>
          <p class="muted" style="margin:4px 0;font-size:0.8rem;">By ${state.sentBackAt ? escapeHtml(state.sentBackAt.ApproverName) : 'unknown'}${state.sentBackAt ? ' · ' + formatDate(state.sentBackAt.Timestamp) : ''}</p>
          ${existingAttachments.length ? `<p class="muted" style="margin:6px 0 2px;">Attachments: ${existingAttachments.map((u, i) => `<a href="${u}" target="_blank" rel="noopener">📎 ${i+1}</a>`).join(' · ')}</p>` : ''}
          <p class="muted" style="margin:6px 0 0;font-size:0.8rem;">👁️ Read only — you can't resubmit here.</p>
        </div>`;
      }
      return `
      <div class="mvoa-list-item" style="border:1px solid #b3261e;">
        <div class="mvoa-row">
          <strong>${escapeHtml(r.Category)} — ${formatAmount(r.Amount)}</strong>
          <span class="mvoa-badge" style="color:#b3261e;background:#fbeaea;">🔁 Sent back</span>
        </div>
        ${r.Vendor ? `<p class="muted" style="margin:4px 0;">To: ${escapeHtml(r.Vendor)}</p>` : ''}
        <p style="margin:4px 0;color:#b3261e;">${state.sentBackAt && state.sentBackAt.Comment ? `"${escapeHtml(state.sentBackAt.Comment)}"` : 'No reason given.'}</p>
        <p class="muted" style="margin:4px 0;font-size:0.8rem;">By ${state.sentBackAt ? escapeHtml(state.sentBackAt.ApproverName) : 'unknown'}${state.sentBackAt ? ' · ' + formatDate(state.sentBackAt.Timestamp) : ''}</p>
        <label style="margin-top:8px;">Description
          <textarea class="fin-sb-desc" data-request-id="${escapeHtml(r.RequestID)}" rows="2">${escapeHtml(r.Description || '')}</textarea>
        </label>
        ${existingAttachments.length ? `<p class="muted" style="margin:6px 0 2px;">Existing attachments: ${existingAttachments.map((u, i) => `<a href="${u}" target="_blank" rel="noopener">📎 ${i+1}</a>`).join(' · ')}</p>` : ''}
        ${existingAttachments.length < 4 ? `
          <p class="muted" style="margin:6px 0 2px;">Add another attachment (optional):</p>
          <div class="fin-sb-attachment-chips" data-request-id="${escapeHtml(r.RequestID)}"></div>
          <div class="fin-sb-attachment-btns" data-request-id="${escapeHtml(r.RequestID)}" style="display:flex;gap:8px;flex-wrap:wrap;margin-top:4px;"></div>
        ` : ''}
        <div style="margin-top:10px;">
          <button class="btn-primary fin-resubmit-btn" data-request-id="${escapeHtml(r.RequestID)}" style="margin:0;">Resubmit</button>
        </div>
        <p class="error-text fin-resubmit-error" data-request-id="${escapeHtml(r.RequestID)}" style="min-height:1em;margin-top:4px;"></p>
      </div>`;
    }).join('');
    body.innerHTML = newCardsHtml + openCardsHtml;
    wireNewItemCards(body, () => render(container));
    // One pending-new-attachments array per sent-back card, keyed by
    // RequestID, so multiple cards on screen at once don't collide.
    sentBackPendingAttachments = {};
    if (currentSectionCanEdit) openOnes.forEach(({ r }) => {
      const existingCount = [r.AttachmentURL_1, r.AttachmentURL_2, r.AttachmentURL_3, r.AttachmentURL_4].filter(Boolean).length;
      if (existingCount >= 4) return;
      sentBackPendingAttachments[r.RequestID] = [];
      renderDocAttachmentPicker(body,
        `.fin-sb-attachment-chips[data-request-id="${r.RequestID}"]`,
        `.fin-sb-attachment-btns[data-request-id="${r.RequestID}"]`,
        sentBackPendingAttachments[r.RequestID], [], 4 - existingCount);
    });
    body.querySelectorAll('.fin-resubmit-btn').forEach(btn => {
      const id = btn.dataset.requestId;
      btn.addEventListener('click', () => runOnce(btn, 'Resubmitting…', () => {
        const descEl = body.querySelector(`.fin-sb-desc[data-request-id="${id}"]`);
        const newDesc = descEl ? descEl.value.trim() : undefined;
        const newAttachments = sentBackPendingAttachments[id] || [];
        return resubmitRequest(id, container, `.fin-resubmit-error[data-request-id="${id}"]`, newDesc, newAttachments);
      }));
    });
  }

  // Final step of the Schedule D workflow — called by the Disbursement
  // Officer's action in the Payments tab once UDNumber/Date have been
  // written into the Expense Sheet row itself (see renderPayments).
  // ADDED Oct 2026 — `extra` ({releaseDate, remarks}) per explicit
  // request for the Release Payment box: PaymentDate below is left
  // completely untouched (still the in-app click timestamp everything
  // else already keys off — month-bucketing, sorting, dashboards), while
  // releaseDate/remarks land in their own new, purely-additive fields.
  async function markPaid(requestId, paymentRef, extra) {
    const req = requestsCache.find(r => r.RequestID === requestId);
    if (!req) return;
    const user = MVOA.getUser();
    const now = new Date().toISOString();
    const updated = Object.assign({}, req, {
      PaymentStatus: 'Paid', PaymentDate: now, PaymentRef: paymentRef || '',
      PaymentReleaseDate: (extra && extra.releaseDate) || '', PaymentRemarks: (extra && extra.remarks) || '',
      DisbursementStage: 'Paid', ClosedDate: now, ClosedBy: user.name, StageEnteredAt: now, StageOpenedAt: ''
    });
    await MVOA.sheetsUpdateRow(TAB_REQUESTS, req.rowNumber, objToRow(REQUEST_COLS, updated));
    await MVOA.logAudit({ module: 'Finance', requestId, eventType: 'Paid', comment: paymentRef || '', statusAfter: 'Paid' });
  }

  // ═══════════════════════════════════════════════════════════════
  // PAYMENTS — the real Schedule D release workflow: Accountant logs the
  // Expense Sheet entry → Treasurer reviews (approve, or send back with a
  // query — may repeat) → Disbursement Officer releases payment. See the
  // header comment for the full column/stage reference.
  // ═══════════════════════════════════════════════════════════════

  function isAccountantPerson(person) {
    const title = (person.Title || '').toLowerCase();
    return (person.Role || '').toUpperCase() === 'ACCT' || title.indexOf('accountant') !== -1;
  }
  function isDisbursementOfficerPerson(person) {
    const title = (person.Title || '').toLowerCase();
    return (person.Role || '').toUpperCase() === 'DISB' || title.indexOf('disbursement officer') !== -1;
  }
  function isTreasurerPerson(person) {
    return roleMatchesToken(person, 'treasurer');
  }
  function isSecretaryPerson(person) {
    return roleMatchesToken(person, 'secretary');
  }
  // ADDED Sept 2026 for "Disable this ATS" permission gating.
  function isPresidentPerson(person) {
    return roleMatchesToken(person, 'president');
  }

  function currentPerson() {
    const user = MVOA.getUser();
    return rolesCache.find(p => p.Name === user.name) || { Name: user.name, Role: user.role, Title: user.title };
  }

  // ADDED Dec 2026 — the Payments tab (and its tab-count badge) used to
  // decide what to show from currentPerson(), i.e. the REAL logged-in
  // user, so "View as Deepa" still showed the developer's all-roles
  // admin view. This returns the impersonated person's Roles row while
  // View As is active, otherwise the real person. Read-only use only —
  // every write button in the Payments tab is already hidden while
  // viewing as someone else (currentSectionCanEdit is forced false).
  function paymentsViewPerson() {
    return viewAsPerson || currentPerson();
  }

  // Bug found in testing: the "Payments" nav-tab count used to tally EVERY
  // request sitting anywhere in the payment pipeline, regardless of which
  // stage — but Accountant/Treasurer/Disbursement Officer each only see
  // their OWN stage's section in the tab itself. A Treasurer could see
  // "(2 open · 1 new)" while "Awaiting your review" was correctly empty,
  // because those 2 were still sitting at the Accountant's stage. This
  // returns exactly the set of requests THIS role can actually see across
  // the sections rendered in renderPayments, so the badge can't disagree
  // with the tab's own content again.
  function paymentsVisibleForCurrentUser() {
    const person = paymentsViewPerson();
    const isAcct = isAccountantPerson(person);
    const isTres = isTreasurerPerson(person);
    const isDisb = isDisbursementOfficerPerson(person);
    const isAdminUser = isAdmin(person);
    const seen = new Set();
    const list = [];
    const add = (arr) => arr.forEach(r => { if (!seen.has(r.RequestID)) { seen.add(r.RequestID); list.push(r); } });
    if (isAcct || isAdminUser) {
      add(requestsCache.filter(r => r.Status === 'Approved' && !r.DisbursementStage && !requiresLinkedPaymentRequest(r) && !isSupersededByPaymentRequest(r)));
      add(requestsCache.filter(r => r.DisbursementStage === 'NeedsCorrection'));
    }
    if (isTres || isAdminUser) add(requestsCache.filter(r => r.DisbursementStage === 'PendingTreasurer'));
    if (isDisb || isAdminUser) {
      add(requestsCache.filter(r => r.DisbursementStage === 'PendingProcurement'));
      add(requestsCache.filter(r => r.DisbursementStage === 'PendingPayment'));
    }
    return list;
  }

  function expenseTabForDate(d) {
    const months = ['Jan','Feb','Mar','Apr','May','Jun','Jul','Aug','Sep','Oct','Nov','Dec'];
    return EXPENSE_TAB_PREFIX + months[d.getMonth()] + String(d.getFullYear()).slice(-2);
  }
  function allKnownExpenseTabs() {
    const tabs = new Set([expenseTabForDate(new Date())]);
    requestsCache.forEach(r => { if (r.ExpenseTab) tabs.add(r.ExpenseTab); });
    return [...tabs].sort().reverse();
  }
  async function readExpenseRow(tab, requestId) {
    const rows = await MVOA.sheetsRead(tab);
    const idx = rows.findIndex((r, i) => i > 0 && r[0] === requestId);
    if (idx === -1) return null;
    return { row: rowToObj(EXPENSE_COLS, rows[idx], idx + 1), rowNumber: idx + 1 };
  }

  async function renderPayments(body, container) {
    const person = paymentsViewPerson();
    const isAcct = isAccountantPerson(person);
    const isTres = isTreasurerPerson(person);
    const isDisb = isDisbursementOfficerPerson(person);
    const isAdminUser = isAdmin(person);

    if (!isAcct && !isTres && !isDisb && !isAdminUser) {
      body.innerHTML = `<p class="muted">Payment release (Expense Sheet entry, Treasurer review, Disbursement) is handled by the Accountant, Treasurer and Disbursement Officer. You don't have any actions here.</p>`;
      return;
    }

    const needsExpenseEntry = requestsCache.filter(r => r.Status === 'Approved' && !r.DisbursementStage && !requiresLinkedPaymentRequest(r) && !isSupersededByPaymentRequest(r));
    const pendingProcurement = requestsCache.filter(r => r.DisbursementStage === 'PendingProcurement');
    const needsCorrection = requestsCache.filter(r => r.DisbursementStage === 'NeedsCorrection');
    const pendingTreasurer = requestsCache.filter(r => r.DisbursementStage === 'PendingTreasurer');
    const pendingPayment = requestsCache.filter(r => r.DisbursementStage === 'PendingPayment');
    const paid = requestsCache.filter(r => r.DisbursementStage === 'Paid')
      .sort(compareRequestedDesc).slice(0, 10);
    body.innerHTML = `<p class="muted">Loading…</p>`;
    // Gap found in testing: "Sent back for correction" was the one
    // section in the whole app without a new-note flag — its Treasurer
    // query IS a Notes-thread entry same as everywhere else, it just
    // wasn't showing the flag proactively (only once opened). Bulk
    // fetch once here, reused by that section below.
    let allNotes = [];
    try {
      const noteRows = await MVOA.sheetsRead(TAB_NOTES);
      allNotes = noteRows.slice(1).map((r, i) => rowToObj(NOTE_COLS, r, i + 2));
    } catch (e) { /* flag just won't show if this fails, non-critical */ }

    body.innerHTML = `
      <div style="margin-bottom:14px;">
        <button id="fin-view-expense-sheet-btn" class="btn-secondary">📅 View Expense Sheet</button>
      </div>
      ${(isAcct || isAdminUser) ? `
        <h3 style="color:var(--mvoa-blue);margin:0 0 8px;">Approved — log Expense Sheet entry</h3>
        ${needsExpenseEntry.length ? '<div id="fin-pay-needentry"></div>' : '<p class="muted">Nothing waiting to be logged.</p>'}
        <h3 style="color:var(--mvoa-blue);margin:20px 0 8px;">Sent back for correction</h3>
        ${needsCorrection.length ? '<div id="fin-pay-correction"></div>' : '<p class="muted">Nothing needs correction right now.</p>'}
      ` : ''}
      ${(isTres || isAdminUser) ? `
        <h3 style="color:var(--mvoa-blue);margin:20px 0 8px;">Awaiting your review</h3>
        ${pendingTreasurer.length ? '<div id="fin-pay-treasurer"></div>' : '<p class="muted">Nothing awaiting your review.</p>'}
        ${pendingPayment.filter(canTreasurerReject).length ? `
          <h3 style="color:var(--mvoa-blue);margin:20px 0 4px;">Approved by you — awaiting disbursement</h3>
          <p class="muted" style="margin:0 0 8px;font-size:0.85rem;">Payment hasn't been released yet, so you can still reject any of these.</p>
          <div id="fin-pay-tres-disb"></div>` : ''}
      ` : ''}
      ${(isDisb || isAdminUser) ? `
        <h3 style="color:var(--mvoa-blue);margin:0 0 8px;">🛒 Approved — awaiting purchase</h3>
        ${pendingProcurement.length ? '<div id="fin-pay-procurement"></div>' : '<p class="muted">Nothing awaiting purchase.</p>'}
        <h3 style="color:var(--mvoa-blue);margin:20px 0 8px;">Ready for payment</h3>
        ${pendingPayment.length ? '<div id="fin-pay-disburse"></div>' : '<p class="muted">Nothing awaiting payment.</p>'}
      ` : ''}
      <h3 style="color:var(--mvoa-blue);margin:20px 0 8px;">Recently paid</h3>
      ${paid.length ? '<div id="fin-pay-recent"></div>' : '<p class="muted">No payments logged yet.</p>'}
    `;

    body.querySelector('#fin-view-expense-sheet-btn').addEventListener('click', () => renderExpenseSheetBrowser(container));

    // Bug found in testing: the "Log Expense Entry" button used to
    // stretch to fill whatever space was left in the row after the
    // category/amount text — so its width varied card to card depending
    // on how long that text was, instead of staying a uniform size, and
    // in the process squeezed how much room the text itself actually got.
    // Explicitly stopping the right-hand side from growing (flex:0 0
    // auto) fixes both at once: every button/badge now sizes to its own
    // content only (uniform across cards, since the button text is
    // identical every time), and the left text — now the only flexible
    // side — gets first claim on the row's width.
    function baseCard(req, extraRight, extraBody) {
      return `
        <div class="mvoa-list-item" data-request-id="${escapeHtml(req.RequestID)}">
          <div class="mvoa-row" style="display:flex;align-items:center;gap:10px;">
            <strong style="flex:1 1 auto;min-width:0;">${escapeHtml(req.Category)} — ${formatAmount(req.Amount)}</strong>
            <span style="flex:0 0 auto;">${extraRight || ''}</span>
          </div>
          ${req.Vendor ? `<p class="muted" style="margin:4px 0;">To: ${escapeHtml(req.Vendor)}</p>` : ''}
          <p class="muted" style="margin:4px 0;font-size:0.8rem;">Requested by ${escapeHtml(req.RequestedBy)} · ${formatDate(req.RequestedDate)}</p>
          ${extraBody || ''}
        </div>`;
    }
    const refreshPayments = () => render(container);

    // Bug found in testing: each block below only checked whether its
    // list had items — not whether the template actually created that
    // section's div for THIS role. A Treasurer-only user has no
    // #fin-pay-needentry div (that's Accountant/Admin-only), but if
    // needsExpenseEntry.length was truthy, this crashed trying to write
    // into a div that never existed — and since that happens at the very
    // top of the function, it silently killed everything after it too,
    // including the Treasurer's own "Awaiting your review" section. Every
    // guard below now matches the exact role condition used when building
    // the template, so a role that can't see a section never touches it.
    if ((isAcct || isAdminUser) && needsExpenseEntry.length) {
      const el = body.querySelector('#fin-pay-needentry');
      const [newOnes, openOnes] = [needsExpenseEntry.filter(isItemNew), needsExpenseEntry.filter(r => !isItemNew(r))];
      el.innerHTML = newOnes.map(req => newItemCardHtml(req, req.Vendor ? `<p class="muted" style="margin:4px 0;">To: ${escapeHtml(req.Vendor)}</p>` : '')).join('')
        + openOnes.map(req => baseCard(req,
          currentSectionCanEdit ? `<button class="btn-primary fin-log-entry-btn" data-request-id="${escapeHtml(req.RequestID)}" style="margin:0;">Log Expense Entry</button>` : '',
          `${attachmentLinksHtml(req)}${currentSectionCanEdit ? '' : '<p class="muted" style="margin:4px 0;">👁️ Read only — you can\'t log an expense entry.</p>'}`
        )).join('');
      wireNewItemCards(el, refreshPayments);
      if (currentSectionCanEdit) el.querySelectorAll('.fin-log-entry-btn').forEach(btn => {
        btn.addEventListener('click', () => openExpenseEntryDialog(btn.dataset.requestId, container, false));
      });
    }
    if ((isAcct || isAdminUser) && needsCorrection.length) {
      const el = body.querySelector('#fin-pay-correction');
      const [newOnes, openOnes] = [needsCorrection.filter(isItemNew), needsCorrection.filter(r => !isItemNew(r))];
      el.innerHTML = newOnes.map(req => newItemCardHtml(req)).join('') + openOnes.map(req => {
        const noteCount = allNotes.filter(n => n.RequestID === req.RequestID).length;
        return `
        <div class="mvoa-list-item" data-request-id="${escapeHtml(req.RequestID)}">
          <div class="mvoa-row">
            <strong>${escapeHtml(req.Category)} — ${formatAmount(req.Amount)}</strong>
            <span class="mvoa-badge" style="color:#a32d2d;background:#fbeaea;">Needs correction</span>
          </div>
          ${req.Vendor ? `<p class="muted" style="margin:4px 0;">To: ${escapeHtml(req.Vendor)}</p>` : ''}
          ${attachmentLinksHtml(req)}
          ${hasUnreadNote(req, noteCount) ? `<p style="margin:4px 0;color:#b3261e;font-weight:600;">🆕 New note</p>` : ''}
          ${notesButtonHtml(req, noteCount, 'fin-corr-notes-toggle', `data-request-id="${escapeHtml(req.RequestID)}" style="margin:6px 6px 0 0;"`)}
          ${currentSectionCanEdit
            ? `<button class="btn-primary fin-edit-entry-btn" data-request-id="${escapeHtml(req.RequestID)}" style="font-size:0.8rem;padding:4px 10px;margin:6px 0 0 0;">Edit &amp; Resubmit</button>`
            : `<p class="muted" style="margin:6px 0 0 0;">👁️ Read only — you can't edit or resubmit this entry.</p>`}
          <div class="fin-corr-notes-body hidden" data-request-id="${escapeHtml(req.RequestID)}"></div>
        </div>`;
      }).join('');
      wireNewItemCards(el, refreshPayments);
      if (currentSectionCanEdit) el.querySelectorAll('.fin-edit-entry-btn').forEach(btn => {
        btn.addEventListener('click', () => openExpenseEntryDialog(btn.dataset.requestId, container, true));
      });
      el.querySelectorAll('.fin-corr-notes-toggle').forEach(btn => {
        btn.addEventListener('click', async () => {
          const id = btn.dataset.requestId;
          const notesBody = el.querySelector(`.fin-corr-notes-body[data-request-id="${id}"]`);
          const isHidden = notesBody.classList.contains('hidden');
          if (!isHidden) { notesBody.classList.add('hidden'); return; }
          notesBody.classList.remove('hidden');
          await renderNotesThread(notesBody, id, btn, !isViewingAs(), container);
        });
      });
    }
    if ((isTres || isAdminUser) && pendingTreasurer.length) {
      const el = body.querySelector('#fin-pay-treasurer');
      // Wrapped in try/catch — previously, if anything in here threw, the
      // section stayed silently blank (badge still said "1 new" with
      // nothing visible to act on, no error shown). Now at minimum an
      // error message appears instead of nothing.
      try {
        const [newOnes, openOnes] = [pendingTreasurer.filter(isItemNew), pendingTreasurer.filter(r => !isItemNew(r))];
        el.innerHTML = newOnes.map(req => newItemCardHtml(req, req.Vendor ? `<p class="muted" style="margin:4px 0;">To: ${escapeHtml(req.Vendor)}</p>` : '')).join('');
        wireNewItemCards(el, refreshPayments);
        openOnes.forEach(async req => {
          const div = document.createElement('div');
          div.className = 'mvoa-list-item';
          div.dataset.requestId = req.RequestID;
          div.innerHTML = `<p class="muted">Loading entry…</p>`;
          el.appendChild(div);
          let entry = null;
          try { entry = req.ExpenseTab ? await readExpenseRow(req.ExpenseTab, req.RequestID) : null; } catch (e) { /* fall through */ }
          div.innerHTML = `
            <div class="mvoa-row">
              <strong>${escapeHtml(req.Category)} — ${formatAmount(req.Amount)}</strong>
              <span class="mvoa-badge" style="color:#8a6d00;background:#fdf1cf;">Awaiting review</span>
            </div>
            ${req.Vendor ? `<p class="muted" style="margin:4px 0;">To: ${escapeHtml(req.Vendor)}</p>` : ''}
            <p class="muted" style="margin:4px 0;font-size:0.85rem;">Initiated by <strong>${escapeHtml(req.RequestedBy || '—')}</strong> · ${formatDate(req.RequestedDate)}</p>
            ${entry ? `
              <p class="muted" style="margin:4px 0;font-size:0.85rem;">Invoice ${escapeHtml(entry.row.InvoiceNumber || '—')} · Gross ${formatAmount(entry.row.GrossAmount)} · GST ${escapeHtml(entry.row.GST || '0')} · TDS ${escapeHtml(entry.row.TDS || '0')} · Net ${formatAmount(entry.row.NetAmount)}</p>
            ` : '<p class="error-text" style="font-size:0.85rem;">Could not load the Expense Sheet entry.</p>'}
            ${attachmentLinksHtml(req) || '<p class="muted" style="margin:4px 0;font-size:0.85rem;">No attachments were submitted with this Payment Request.</p>'}
            ${currentSectionCanEdit ? `
            <div style="margin-top:8px;display:flex;gap:8px;flex-wrap:wrap;">
              <button class="btn-primary fin-treasurer-approve-btn" data-request-id="${escapeHtml(req.RequestID)}" style="margin:0;">Approve</button>
              <button class="btn-secondary fin-treasurer-sendback-btn" data-request-id="${escapeHtml(req.RequestID)}" style="margin:0;">Send Back with Query</button>
              ${canTreasurerReject(req) ? `<button class="btn-secondary fin-treasurer-reject-btn" data-request-id="${escapeHtml(req.RequestID)}" style="margin:0;color:#b3261e;">🚫 Reject</button>` : ''}
            </div>
            <p class="error-text fin-treasurer-error" data-request-id="${escapeHtml(req.RequestID)}" style="min-height:1em;margin-top:4px;"></p>
            ` : `<p class="muted" style="margin:8px 0 0 0;">👁️ Read only — you can't approve or send back this request.</p>`}
          `;
          if (currentSectionCanEdit) {
            div.querySelector('.fin-treasurer-approve-btn').addEventListener('click', e => runOnce(e.currentTarget, 'Approving…', () => treasurerApprove(req.RequestID, container)));
            div.querySelector('.fin-treasurer-sendback-btn').addEventListener('click', e => {
              const q = prompt('What needs to be corrected? (this will be sent to the Accountant)');
              if (q && q.trim()) runOnce(e.currentTarget, 'Sending…', () => treasurerSendBack(req.RequestID, q.trim(), container));
            });
            const rejBtn = div.querySelector('.fin-treasurer-reject-btn');
            if (rejBtn) rejBtn.addEventListener('click', () => openTreasurerRejectDialog(req.RequestID, container));
          }
        });
      } catch (e) {
        el.innerHTML = `<p class="error-text">Could not display items awaiting review: ${escapeHtml(e.message)}. Try ↻ Refresh, or open the browser console for details.</p>`;
      }
    }
    if ((isTres || isAdminUser) && body.querySelector('#fin-pay-tres-disb')) {
      const el = body.querySelector('#fin-pay-tres-disb');
      el.innerHTML = pendingPayment.filter(canTreasurerReject).map(req => baseCard(req,
        `<span class="mvoa-badge" style="color:#0f6e56;background:#eaf5ef;">Awaiting Disbursement Officer</span>`,
        `${currentSectionCanEdit ? `<div style="margin-top:6px;"><button class="btn-secondary fin-treasurer-reject-btn" data-request-id="${escapeHtml(req.RequestID)}" style="margin:0;color:#b3261e;">🚫 Reject before payment</button></div>` : ''}`
      )).join('');
      el.querySelectorAll('.fin-treasurer-reject-btn').forEach(btn => {
        btn.addEventListener('click', () => openTreasurerRejectDialog(btn.dataset.requestId, container));
      });
    }
    if ((isDisb || isAdminUser) && pendingProcurement.length) {
      const el = body.querySelector('#fin-pay-procurement');
      const [newOnes, openOnes] = [pendingProcurement.filter(isItemNew), pendingProcurement.filter(r => !isItemNew(r))];
      el.innerHTML = newOnes.map(req => newItemCardHtml(req, req.Description ? `<p class="muted" style="margin:4px 0;">${escapeHtml(req.Description)}</p>` : '')).join('')
        + openOnes.map(req => `
        <div class="mvoa-list-item" data-request-id="${escapeHtml(req.RequestID)}">
          <div class="mvoa-row">
            <strong>${escapeHtml(req.Category)} — ${formatAmount(req.Amount)}</strong>
            <span class="mvoa-badge" style="color:#8a6d00;background:#fdf1cf;">Approved — go ahead and buy this</span>
          </div>
          ${req.Description ? `<p class="muted" style="margin:4px 0;">${escapeHtml(req.Description)}</p>` : ''}
          <p class="muted" style="margin:4px 0;font-size:0.8rem;">Requested by ${escapeHtml(req.RequestedBy)} · ${formatDate(req.RequestedDate)}</p>
          ${attachmentLinksHtml(req)}
          ${currentSectionCanEdit ? `
          <div style="margin-top:8px;">
            <p class="muted" style="margin:0 0 4px;font-size:0.85rem;">Once you've made the purchase, attach the invoice and the payment details:</p>
            <div class="fin-proc-attachment-chips" data-request-id="${escapeHtml(req.RequestID)}"></div>
            <div class="fin-proc-attachment-btns" data-request-id="${escapeHtml(req.RequestID)}" style="display:flex;gap:8px;flex-wrap:wrap;margin:4px 0 6px;"></div>
            <select class="fin-proc-bank-select" data-request-id="${escapeHtml(req.RequestID)}" style="width:100%;margin-bottom:6px;">
              <option value="">— Select Bank used for this payment —</option>
              <option value="HDFC">HDFC</option>
              <option value="IOB">IOB</option>
              <option value="Amazon Pay Balance">Amazon Pay Balance</option>
            </select>
            <input type="text" class="fin-proc-ref" data-request-id="${escapeHtml(req.RequestID)}" placeholder="Payment reference (UTR / Order ID / Card txn ref)" style="width:100%;margin-bottom:6px;box-sizing:border-box;">
            <label class="muted" style="font-size:0.8rem;">Date paid
              <input type="date" class="fin-proc-date" data-request-id="${escapeHtml(req.RequestID)}" style="width:100%;margin-bottom:6px;box-sizing:border-box;">
            </label>
            <button class="btn-primary fin-proc-submit-btn" data-request-id="${escapeHtml(req.RequestID)}" style="margin:0;">Send Invoice to Accountant</button>
          </div>
          <p class="error-text fin-proc-error" data-request-id="${escapeHtml(req.RequestID)}" style="min-height:1em;margin-top:4px;"></p>
          ` : `<p class="muted" style="margin:8px 0 0 0;">👁️ Read only — you can't record this purchase.</p>`}
        </div>`).join('');
      wireNewItemCards(el, refreshPayments);
      procurementPendingAttachments = {};
      if (currentSectionCanEdit) openOnes.forEach(req => {
        procurementPendingAttachments[req.RequestID] = [];
        renderDocAttachmentPicker(el,
          `.fin-proc-attachment-chips[data-request-id="${req.RequestID}"]`,
          `.fin-proc-attachment-btns[data-request-id="${req.RequestID}"]`,
          procurementPendingAttachments[req.RequestID], ['Vendor Invoice'], 1);
      });
      if (currentSectionCanEdit) el.querySelectorAll('.fin-proc-submit-btn').forEach(btn => {
        btn.addEventListener('click', () => runOnce(btn, 'Saving…', () => submitProcurement(btn.dataset.requestId, el, container)));
      });
    }
    if ((isDisb || isAdminUser) && pendingPayment.length) {
      const el = body.querySelector('#fin-pay-disburse');
      const [newOnes, openOnes] = [pendingPayment.filter(isItemNew), pendingPayment.filter(r => !isItemNew(r))];
      el.innerHTML = newOnes.map(req => newItemCardHtml(req, req.Vendor ? `<p class="muted" style="margin:4px 0;">To: ${escapeHtml(req.Vendor)}</p>` : '')).join('')
        + openOnes.map(req => `
        <div class="mvoa-list-item" data-request-id="${escapeHtml(req.RequestID)}">
          <div class="mvoa-row">
            <strong>${escapeHtml(req.Category)} — ${formatAmount(req.Amount)}</strong>
            <span class="mvoa-badge" style="color:#0f6e56;background:#eaf5ef;">Treasurer approved</span>
          </div>
          ${req.Vendor ? `<p class="muted" style="margin:4px 0;">To: ${escapeHtml(req.Vendor)}</p>` : ''}
          <p class="muted" style="margin:4px 0;font-size:0.8rem;">Initiated by ${escapeHtml(req.RequestedBy || '—')} · ${formatDate(req.RequestedDate)}</p>
          ${currentSectionCanEdit ? `
          <div style="margin-top:8px;">
            <select class="fin-bank-select" data-request-id="${escapeHtml(req.RequestID)}" style="width:100%;margin-bottom:6px;">
              <option value="">— Select Bank —</option>
              <option value="HDFC">HDFC</option>
              <option value="IOB">IOB</option>
              <option value="Amazon Pay Balance">Amazon Pay Balance</option>
            </select>
            <input type="text" class="fin-ud-number" data-request-id="${escapeHtml(req.RequestID)}" placeholder="UD Number / Cheque / UTR" style="width:100%;margin-bottom:6px;">
            <label style="font-size:0.8rem;" class="muted">Date of Release of Payment
              <input type="date" class="fin-pay-release-date" data-request-id="${escapeHtml(req.RequestID)}" value="${todayYmd()}" style="width:100%;margin-bottom:6px;box-sizing:border-box;">
            </label>
            <textarea class="fin-pay-remarks" data-request-id="${escapeHtml(req.RequestID)}" rows="2" placeholder="Remarks (optional)" style="width:100%;margin-bottom:6px;box-sizing:border-box;"></textarea>
            <button class="btn-primary fin-disburse-btn" data-request-id="${escapeHtml(req.RequestID)}" style="margin:0;">Release Payment</button>
          </div>
          <p class="error-text fin-disburse-error" data-request-id="${escapeHtml(req.RequestID)}" style="min-height:1em;margin-top:4px;"></p>
          ` : `<p class="muted" style="margin:8px 0 0 0;">👁️ Read only — you can't release this payment.</p>`}
        </div>`).join('');
      wireNewItemCards(el, refreshPayments);
      if (currentSectionCanEdit) el.querySelectorAll('.fin-disburse-btn').forEach(btn => {
        btn.addEventListener('click', () => runOnce(btn, 'Releasing…', () => disbursePayment(btn.dataset.requestId, el, container)));
      });
    }
    if (paid.length) {
      const el = body.querySelector('#fin-pay-recent');
      el.innerHTML = paid.map(req => baseCard(req,
        `<span class="mvoa-badge" style="color:#185fa5;background:#e6f1fb;">Paid ${req.PaymentRef ? '· ' + escapeHtml(req.PaymentRef) : ''}</span>`
      )).join('');
    }
  }

  // ─── Accountant: Log / Edit Expense Sheet entry ───────────────
  function openExpenseEntryDialog(requestId, container, isCorrection) {
    const req = requestsCache.find(r => r.RequestID === requestId);
    if (!req) return;
    const modal = document.createElement('div');
    modal.className = 'ops-qr-modal';
    modal.innerHTML = `<div class="ops-qr-box" style="text-align:left;max-height:85vh;overflow-y:auto;-webkit-overflow-scrolling:touch;"><p class="muted">Loading…</p></div>`;
    document.body.appendChild(modal);

    (async () => {
      let existing = null;
      if (isCorrection && req.ExpenseTab) {
        try { existing = (await readExpenseRow(req.ExpenseTab, requestId)) || null; } catch (e) { /* fresh form if unreadable */ }
      }
      const e = (existing && existing.row) || {};
      const tabs = allKnownExpenseTabs();
      const box = modal.querySelector('.ops-qr-box');
      box.innerHTML = `
        <style>
          /* Hides the native up/down stepper on TDS Rate (%) — a percentage
             typed once doesn't benefit from click-to-increment, and it was
             easy to bump by mistake. */
          .fin-no-spinner::-webkit-outer-spin-button,
          .fin-no-spinner::-webkit-inner-spin-button { -webkit-appearance: none; margin: 0; }
          .fin-no-spinner { -moz-appearance: textfield; }
        </style>
        <button id="fin-exp-cancel-top" class="btn-secondary" style="position:sticky;top:0;float:right;z-index:1;">✕ Close</button>
        <h3>${isCorrection ? 'Edit' : 'Log'} Expense Entry — ${escapeHtml(req.Category)}</h3>
        ${attachmentLinksHtml(req) || '<p class="muted" style="margin:0 0 8px;">No attachments were submitted with this Payment Request.</p>'}
        ${req.ProcurementInvoiceURL ? `
          <div class="mvoa-list-item" style="margin:0 0 10px;">
            <p style="margin:0 0 4px;font-weight:600;">🛒 Purchase details (from Disbursement Officer)</p>
            <p class="muted" style="margin:2px 0;"><a href="${escapeHtml(req.ProcurementInvoiceURL)}" target="_blank" rel="noopener">📄 View Invoice</a></p>
            <p class="muted" style="margin:2px 0;">Paid via ${escapeHtml(req.ProcurementBank || '—')} · Ref: ${escapeHtml(req.ProcurementRef || '—')} · ${formatDate(req.ProcurementDate)}</p>
            <p class="muted" style="margin:2px 0;">Procured by ${escapeHtml(req.ProcuredBy || '—')}</p>
            <p class="muted" style="margin:2px 0;font-size:0.8rem;">This payment has already been made — approving this entry (Treasurer) will close the request directly, with no separate Release Payment step.</p>
          </div>
        ` : ''}
        <label>Month (Expense Sheet tab)
          <select id="fin-exp-tab" ${isCorrection ? 'disabled' : ''}>
            ${tabs.map(t => `<option value="${t}" ${req.ExpenseTab === t ? 'selected' : ''}>${t.replace(EXPENSE_TAB_PREFIX,'')}</option>`).join('')}
          </select>
        </label>
        <label>Vendor <input id="fin-exp-vendor" type="text" value="${escapeHtml(e.Vendor || req.Vendor || '')}"></label>
        <label>Invoice Date <input id="fin-exp-invdate" type="date"></label>
        <label>Invoice Number <input id="fin-exp-invno" type="text" value="${escapeHtml(e.InvoiceNumber || '')}"></label>
        <label>Invoice Period / Purpose <input id="fin-exp-purpose" type="text" value="${escapeHtml(e.InvoicePeriodPurpose || req.Description || '')}"></label>
        <label>Period <input id="fin-exp-period" type="text" value="${escapeHtml(e.Period || '')}"></label>
        <label>Gross Amount (₹) <input id="fin-exp-gross" type="number" min="0" value="${escapeHtml(e.GrossAmount !== undefined ? e.GrossAmount : req.Amount)}"></label>
        <label>GST Applicable? <select id="fin-exp-gst">
          <option value="No" ${(e.GST || 'No') === 'No' ? 'selected' : ''}>No</option>
          <option value="Yes" ${e.GST === 'Yes' ? 'selected' : ''}>Yes</option>
        </select></label>
        <label>TDS Rate (%) <input id="fin-exp-tdsrate" class="fin-no-spinner" type="number" min="0" value="${escapeHtml(e.TDSRate || 0)}"></label>
        <label>TDS (₹) <input id="fin-exp-tds" type="number" min="0" value="${escapeHtml(e.TDS || 0)}"></label>
        <p class="muted" id="fin-exp-tds-note" style="margin:-6px 0 0;font-size:0.8rem;"></p>
        <label>Less / Add (₹, +/-) <input id="fin-exp-lessadd" type="number" value="${escapeHtml(e.LessAdd || 0)}"></label>
        <label>Net Amount (₹) <input id="fin-exp-net" type="number" min="0" readonly style="background:#eee;" value="${escapeHtml(e.NetAmount || '')}"></label>
        <button id="fin-exp-save" class="btn-primary" style="margin-top:10px;">${isCorrection ? 'Resubmit to Treasurer' : 'Save &amp; Send to Treasurer'}</button>
        <button id="fin-exp-cancel" class="btn-secondary">Cancel</button>
        <p class="error-text" id="fin-exp-error"></p>
      `;
      box.querySelector('#fin-exp-cancel-top').addEventListener('click', () => modal.remove());
      box.querySelector('#fin-exp-cancel').addEventListener('click', () => modal.remove());
      box.querySelector('#fin-exp-save').addEventListener('click', () => saveExpenseEntry(req, modal, container, isCorrection, existing));

      // Live TDS / Net Amount calculation. TDS (₹) is auto-derived ONLY
      // when GST Applicable = Yes — the Gross Amount is GST-inclusive in
      // that case, so TDS is computed on the pre-GST base (Gross / 1.18),
      // not on the GST-inclusive figure — and becomes read-only so it
      // can't drift out of sync with that formula by manual edit. When
      // GST = No, TDS (₹) goes back to a plain manual entry (no reliable
      // base to derive it from). Net Amount = Gross − TDS(₹) − Less/Add
      // is unconditional and always read-only, per explicit instruction.
      const grossEl = box.querySelector('#fin-exp-gross');
      const gstEl = box.querySelector('#fin-exp-gst');
      const tdsRateEl = box.querySelector('#fin-exp-tdsrate');
      const tdsEl = box.querySelector('#fin-exp-tds');
      const lessAddEl = box.querySelector('#fin-exp-lessadd');
      const netEl = box.querySelector('#fin-exp-net');
      const tdsNoteEl = box.querySelector('#fin-exp-tds-note');
      const round2 = n => Math.round(Number(n) || 0);
      function recalc() {
        const gross = Number(grossEl.value) || 0;
        const gstApplicable = gstEl.value === 'Yes';
        if (gstApplicable) {
          const baseAmount = gross / 1.18; // Gross Amount is GST-inclusive — TDS applies to the pre-GST base
          tdsEl.value = round2(baseAmount * (Number(tdsRateEl.value) || 0) / 100);
          tdsEl.readOnly = true;
          tdsEl.style.background = '#eee';
          tdsNoteEl.textContent = 'Auto-calculated: (Gross ÷ 1.18) × TDS Rate — GST Applicable is Yes.';
        } else {
          tdsEl.readOnly = false;
          tdsEl.style.background = '';
          tdsNoteEl.textContent = '';
        }
        netEl.value = round2(gross - (Number(tdsEl.value) || 0) - (Number(lessAddEl.value) || 0));
      }
      [grossEl, tdsRateEl, tdsEl, lessAddEl].forEach(el => el.addEventListener('input', recalc));
      gstEl.addEventListener('change', recalc);
      recalc();
    })();
  }

  async function saveExpenseEntry(req, modal, container, isCorrection, existing) {
    const box = modal.querySelector('.ops-qr-box');
    const errEl = box.querySelector('#fin-exp-error');
    const saveBtn = box.querySelector('#fin-exp-save');
    const val = id => box.querySelector(id).value;
    const gross = Number(val('#fin-exp-gross')) || 0;
    const vendor = val('#fin-exp-vendor').trim();
    if (!vendor) { errEl.textContent = 'Vendor is required.'; return; }
    if (gross <= 0) { errEl.textContent = 'Gross Amount must be greater than zero.'; return; }
    setBtnBusy(saveBtn, 'Saving…');

    const tabName = isCorrection ? req.ExpenseTab : val('#fin-exp-tab');
    // "Passed By" records the Accountant who logged (or re-logged, after a
    // correction) this Expense Sheet entry — refreshed on every save by
    // the Accountant. "Approved By" is a separate sign-off, populated only
    // when the Treasurer approves it (see treasurerApprove below).
    const preparer = MVOA.getUser();
    const passedByStamp = `${preparer.name} · ${formatStampDate()}`;
    const entryRow = {
      RequestID: req.RequestID,
      SlNo: (existing && existing.row.SlNo) || '',
      Vendor: vendor, InvoiceDate: val('#fin-exp-invdate'), InvoiceNumber: val('#fin-exp-invno'),
      InvoicePeriodPurpose: val('#fin-exp-purpose'), Period: val('#fin-exp-period'),
      GrossAmount: gross, GST: val('#fin-exp-gst'), TDSRate: Number(val('#fin-exp-tdsrate')) || 0,
      TDS: Number(val('#fin-exp-tds')) || 0, LessAdd: Number(val('#fin-exp-lessadd')) || 0,
      NetAmount: Number(val('#fin-exp-net')) || gross,
      NelsonCheck: (existing && existing.row.NelsonCheck) || '', LakshmanCheck: (existing && existing.row.LakshmanCheck) || '',
      ApprovedBy: (existing && existing.row.ApprovedBy) || '', PassedBy: passedByStamp, UDNumber: '', Date: '',
      // Carries the Disbursement Officer's already-recorded Bank straight
      // into the entry (see submitProcurement) for a ProcuredByDisbursement
      // request — payment already happened, so there's nothing left for
      // this field to wait on. Blank for every normal request, same as
      // before this feature existed.
      Bank: (existing && existing.row.Bank) || req.ProcurementBank || '',
      Remarks: (existing && existing.row.Remarks) || ''
    };

    try {
      if (isCorrection && existing) {
        await MVOA.sheetsUpdateRow(tabName, existing.rowNumber, objToRow(EXPENSE_COLS, entryRow));
      } else {
        await MVOA.sheetsEnsureTab(tabName, EXPENSE_COLS);
        const existingRows = await MVOA.sheetsRead(tabName);
        entryRow.SlNo = existingRows.length; // header counts as row 1, so this is the new row's position
        await MVOA.sheetsAppend(tabName, objToRow(EXPENSE_COLS, entryRow));
      }
      const updatedReq = Object.assign({}, req, {
        DisbursementStage: 'PendingTreasurer', ExpenseTab: tabName,
        ExpenseRow: isCorrection && existing ? existing.rowNumber : '',
        StageEnteredAt: new Date().toISOString(), StageOpenedAt: ''
      });
      await MVOA.sheetsUpdateRow(TAB_REQUESTS, req.rowNumber, objToRow(REQUEST_COLS, updatedReq));
      await MVOA.logAudit({ module: 'Finance', requestId: req.RequestID, eventType: isCorrection ? 'Expense entry resubmitted' : 'Expense entry logged', comment: '', statusAfter: 'PendingTreasurer' });
      modal.remove();
      await loadAll(true);
      render(container);
    } catch (err) {
      errEl.textContent = 'Could not save: ' + err.message;
      clearBtnBusy(saveBtn, isCorrection ? 'Resubmit to Treasurer' : 'Save & Send to Treasurer');
    }
  }

  // ─── Treasurer: Approve or send back ──────────────────────────
  async function treasurerApprove(requestId, container) {
    const req = requestsCache.find(r => r.RequestID === requestId);
    if (!req || !req.ExpenseTab) return;
    const user = MVOA.getUser();
    const errEl = document.querySelector(`.fin-treasurer-error[data-request-id="${requestId}"]`);
    try {
      const entry = await readExpenseRow(req.ExpenseTab, requestId);
      if (!entry) throw new Error('Expense Sheet entry not found');
      // Treasurer's approval of the Expense Sheet entry auto-populates
      // "Approved By" — "Passed By" (the Accountant who logged the entry)
      // is left untouched here.
      const approvalStamp = `${user.name} · ${formatStampDate()}`;
      const updatedEntry = Object.assign({}, entry.row, { ApprovedBy: approvalStamp });
      // A ProcurementRef on the request means this went through the
      // Disbursement-Officer-procured path (e.g. Online Purchase) — the
      // Disbursement Officer already paid and recorded the reference
      // BEFORE the Accountant ever logged this entry (see
      // submitProcurement), so there's nothing left for a separate
      // "Release Payment" step to do. Finish the Expense Sheet entry with
      // that already-known reference and settle the request straight to
      // Paid, instead of routing it to PendingPayment.
      const alreadyPaid = !!req.ProcurementRef;
      if (alreadyPaid) {
        updatedEntry.UDNumber = req.ProcurementRef;
        updatedEntry.Date = req.ProcurementDate ? formatStampDate(new Date(req.ProcurementDate)) : '';
        updatedEntry.Bank = req.ProcurementBank || entry.row.Bank || '';
      }
      // A "Petty Cash Payment" Payment Request settles by adjusting the
      // float, not by an actual bank/cheque disbursement — no UD Number
      // or Bank to collect, so skip the Disbursement Officer step
      // entirely and close the request straight to Paid on this second
      // Treasurer approval, same as every other payment except for that
      // one skipped step. computeFloatBalance() picks up the deduction
      // the moment DisbursementStage flips to 'Paid', exactly the way a
      // Replenishment's amount is only added back once ITS
      // DisbursementStage is 'Paid'.
      const isPettyCashSettlement = !alreadyPaid && isPettyCashPaymentRequest(req);
      await MVOA.sheetsUpdateRow(req.ExpenseTab, entry.rowNumber, objToRow(EXPENSE_COLS, updatedEntry));
      const now = new Date().toISOString();
      const updatedReq = alreadyPaid
        ? Object.assign({}, req, {
            DisbursementStage: 'Paid', ExpenseRow: entry.rowNumber,
            PaymentStatus: 'Paid', PaymentDate: req.ProcurementDate || now, PaymentRef: req.ProcurementRef,
            ClosedDate: now, ClosedBy: user.name, StageEnteredAt: now, StageOpenedAt: ''
          })
        : isPettyCashSettlement
        ? Object.assign({}, req, {
            DisbursementStage: 'Paid', ExpenseRow: entry.rowNumber,
            PaymentStatus: 'Paid', PaymentDate: now, PaymentRef: 'Adjusted against Petty Cash Float',
            ClosedDate: now, ClosedBy: user.name, StageEnteredAt: now, StageOpenedAt: ''
          })
        : Object.assign({}, req, { DisbursementStage: 'PendingPayment', ExpenseRow: entry.rowNumber, StageEnteredAt: now, StageOpenedAt: '' });
      await MVOA.sheetsUpdateRow(TAB_REQUESTS, req.rowNumber, objToRow(REQUEST_COLS, updatedReq));
      await MVOA.logAudit({
        module: 'Finance', requestId,
        eventType: alreadyPaid ? 'Treasurer approved — payment already made, closed' : isPettyCashSettlement ? 'Treasurer approved — settled against Petty Cash Float' : 'Treasurer approved',
        comment: '', statusAfter: (alreadyPaid || isPettyCashSettlement) ? 'Paid' : 'PendingPayment'
      });
      await loadAll(true);
      render(container);
    } catch (e) {
      if (errEl) errEl.textContent = 'Could not approve: ' + e.message;
    }
  }

  // ADDED Oct 2026 — Treasurer REJECT on a Payment Request, at either of
  // the two points after its approval chain is done and before money
  // moves: (1) Expense Sheet entry submitted for review (DisbursementStage
  // 'PendingTreasurer', alongside the existing Send Back) and (2) already
  // approved by the Treasurer but not yet released by the Disbursement
  // Officer ('PendingPayment'). Either way the Payment Request is closed
  // for good (Status 'Rejected'); if it's still needed the requester raises
  // a fresh one. Payment Requests only, and not ones whose purchase the
  // Disbursement Officer already paid (ProcurementRef) — money has already
  // moved on those, so rejecting would misrepresent reality.
  function canTreasurerReject(req) {
    return !!req && req.RequestType === 'PaymentRequest' && req.Status === 'Approved' &&
      (req.DisbursementStage === 'PendingTreasurer' || req.DisbursementStage === 'PendingPayment') &&
      !req.ProcurementRef;
  }
  function openTreasurerRejectDialog(requestId, container) {
    const req = requestsCache.find(r => r.RequestID === requestId);
    if (!req || !canTreasurerReject(req)) return;
    const beforePay = req.DisbursementStage === 'PendingPayment';
    const modal = document.createElement('div');
    modal.className = 'ops-qr-modal';
    modal.innerHTML = `
      <div class="ops-qr-box" style="text-align:left;max-height:85vh;overflow-y:auto;-webkit-overflow-scrolling:touch;">
        <h3 style="margin-top:0;color:#b3261e;">🚫 Reject Payment Request</h3>
        <p style="margin:0 0 4px;"><strong>${escapeHtml(req.RequestID)} · ${escapeHtml(req.Category)} — ${formatAmount(req.Amount)}</strong></p>
        ${req.Vendor ? `<p class="muted" style="margin:0 0 8px;">To: ${escapeHtml(req.Vendor)}</p>` : ''}
        <p class="muted" style="margin:0 0 8px;font-size:0.85rem;">${beforePay ? 'You have already approved this and it is waiting for the Disbursement Officer; no payment has been released yet. ' : ''}Rejecting cancels this Payment Request. If it still needs to be paid, the requester will have to raise a new one.</p>
        <textarea id="fin-trej-reason" rows="4" placeholder="Reason for rejection (required) — the requester and Accountant will see this" style="width:100%;box-sizing:border-box;margin-bottom:6px;"></textarea>
        <p class="error-text" id="fin-trej-err" style="min-height:1em;margin:0 0 6px;"></p>
        <div style="display:flex;gap:8px;flex-wrap:wrap;">
          <button id="fin-trej-confirm" class="btn-primary" style="margin:0;background:#b3261e;">Reject Payment Request</button>
          <button id="fin-trej-cancel" class="btn-secondary" style="margin:0;">Cancel</button>
        </div>
      </div>`;
    document.body.appendChild(modal);
    const close = () => { if (modal.parentNode) modal.parentNode.removeChild(modal); };
    modal.querySelector('#fin-trej-cancel').addEventListener('click', close);
    const confirmBtn = modal.querySelector('#fin-trej-confirm');
    confirmBtn.addEventListener('click', async () => {
      const reason = modal.querySelector('#fin-trej-reason').value.trim();
      const errEl = modal.querySelector('#fin-trej-err');
      if (!reason) { errEl.textContent = 'Please enter the reason for rejecting this Payment Request.'; return; }
      errEl.textContent = '';
      setBtnBusy(confirmBtn, 'Rejecting…');
      try {
        await treasurerReject(requestId, reason);
        close();
        await loadAll(true);
        render(container);
      } catch (e) {
        errEl.textContent = 'Could not reject: ' + e.message;
        clearBtnBusy(confirmBtn, 'Reject Payment Request');
      }
    });
  }
  async function treasurerReject(requestId, reason) {
    // Re-read the live row rather than trusting the dialog's snapshot — the
    // Disbursement Officer may have released payment in the meantime.
    await loadAll(true);
    const req = requestsCache.find(r => r.RequestID === requestId);
    if (!req) throw new Error('Request not found');
    if (!canTreasurerReject(req)) throw new Error('This Payment Request has already moved on (it may have just been paid or sent back) — refresh and check its status.');
    const user = MVOA.getUser();
    const now = new Date().toISOString();
    const wasBeforePay = req.DisbursementStage === 'PendingPayment';
    const approvalId = await nextApprovalId();
    await MVOA.sheetsAppend(TAB_APPROVALS, objToRow(APPROVAL_COLS, {
      ApprovalID: approvalId, RequestID: requestId, ApproverName: user.name, ApproverRole: user.role || '',
      Stage: PAYMENT_REVIEW_STAGE, Decision: 'Rejected', Comment: reason, Timestamp: now,
      AmountAtDecision: req.Amount, AmountModified: '', ModifiedAmount: ''
    }));
    // DisbursementStage is cleared so the request drops out of every
    // Accountant / Treasurer / Disbursement Officer queue (they all filter
    // on it); ExpenseTab/ExpenseRow are kept for reference.
    const updated = Object.assign({}, req, {
      Status: 'Rejected', DisbursementStage: '', ClosedDate: now, ClosedBy: user.name,
      StageEnteredAt: now, StageOpenedAt: '', NotesOpenedAt: ''
    });
    await MVOA.sheetsUpdateRow(TAB_REQUESTS, req.rowNumber, objToRow(REQUEST_COLS, updated));
    // Same rationale also goes into the Notes thread so the Accountant and
    // requester (who may not open the approval trail) see it.
    try {
      const noteId = MVOA.nextId('FNOTE', []);
      await MVOA.sheetsAppend(TAB_NOTES, objToRow(NOTE_COLS, {
        NoteID: noteId, RequestID: requestId, Author: user.name, Timestamp: now,
        Note: '🚫 Rejected by Treasurer' + (wasBeforePay ? ' (before disbursement)' : ' (payment review)') + ': ' + reason
      }));
    } catch (e) { /* the approval row + status are the record; the note is a convenience */ }
    // Mark the Expense Sheet row so it doesn't read as a live, unpaid
    // entry. Best-effort — the request itself is already rejected.
    try {
      if (req.ExpenseTab) {
        const entry = await readExpenseRow(req.ExpenseTab, requestId);
        if (entry) {
          await MVOA.sheetsUpdateRow(req.ExpenseTab, entry.rowNumber, objToRow(EXPENSE_COLS, Object.assign({}, entry.row, {
            UDNumber: `REJECTED by Treasurer ${user.name} · ${formatStampDate()}`
          })));
        }
      }
    } catch (e) { /* non-critical */ }
    await MVOA.logAudit({
      module: 'Finance', requestId,
      eventType: wasBeforePay ? 'Treasurer rejected (before disbursement)' : 'Treasurer rejected (payment review)',
      comment: reason, statusAfter: 'Rejected'
    });
  }

  async function treasurerSendBack(requestId, query, container) {
    const req = requestsCache.find(r => r.RequestID === requestId);
    if (!req) return;
    const user = MVOA.getUser();
    const errEl = document.querySelector(`.fin-treasurer-error[data-request-id="${requestId}"]`);
    // Bug found in testing: a failed attempt (e.g. a network timeout)
    // left its error text sitting in this element — clicking the button
    // again to retry ran a genuinely new attempt, but with no visible
    // change until it either succeeded (full re-render replaces
    // everything, including this text) or failed again with the exact
    // same message, it looked indistinguishable from "nothing happened."
    // Clearing it here, right before the retry actually starts, makes a
    // fresh attempt visibly distinct from a stale leftover error.
    if (errEl) errEl.textContent = 'Sending…';
    try {
      const existingNoteIds = [];
      const noteId = MVOA.nextId('FNOTE', existingNoteIds);
      await MVOA.sheetsAppend(TAB_NOTES, objToRow(NOTE_COLS, {
        NoteID: noteId, RequestID: requestId, Author: user.name, Timestamp: new Date().toISOString(),
        Note: '⚠️ Sent back for correction: ' + query
      }));
      const updatedReq = Object.assign({}, req, { DisbursementStage: 'NeedsCorrection', StageEnteredAt: new Date().toISOString(), StageOpenedAt: '' });
      await MVOA.sheetsUpdateRow(TAB_REQUESTS, req.rowNumber, objToRow(REQUEST_COLS, updatedReq));
      await MVOA.logAudit({ module: 'Finance', requestId, eventType: 'Sent back for correction', comment: query, statusAfter: 'NeedsCorrection' });
      await loadAll(true);
      render(container);
    } catch (e) {
      if (errEl) errEl.textContent = 'Could not send back: ' + e.message;
    }
  }

  // ─── Disbursement Officer: release payment ────────────────────
  // REVISED Oct 2026 per explicit request: "add a box for 'remarks' and
  // 'date of release of payment'." The release date typed here now also
  // drives the Expense Sheet's own 'Date' column below (previously always
  // auto-stamped to "today" via formatStampDate() regardless of when the
  // payment was actually released — a real gap if this is logged a day or
  // two after the fact) — same conversion submitProcurement already uses
  // for its own date picker, so both stay consistent with each other.
  async function disbursePayment(requestId, scopeEl, container) {
    const req = requestsCache.find(r => r.RequestID === requestId);
    if (!req || !req.ExpenseTab) return;
    const errEl = scopeEl.querySelector(`.fin-disburse-error[data-request-id="${requestId}"]`);
    const udInput = scopeEl.querySelector(`.fin-ud-number[data-request-id="${requestId}"]`);
    const bankSelect = scopeEl.querySelector(`.fin-bank-select[data-request-id="${requestId}"]`);
    const releaseDateInput = scopeEl.querySelector(`.fin-pay-release-date[data-request-id="${requestId}"]`);
    const remarksInput = scopeEl.querySelector(`.fin-pay-remarks[data-request-id="${requestId}"]`);
    const udNumber = udInput ? udInput.value.trim() : '';
    const bank = bankSelect ? bankSelect.value : '';
    const releaseDate = releaseDateInput ? releaseDateInput.value : '';
    const remarks = remarksInput ? remarksInput.value.trim() : '';
    if (!bank) { if (errEl) errEl.textContent = 'Please select which Bank this was paid from.'; return; }
    if (!udNumber) { if (errEl) errEl.textContent = 'Please enter a UD Number / Cheque / UTR reference.'; return; }
    if (!releaseDate) { if (errEl) errEl.textContent = 'Please enter the date of release of payment.'; return; }
    try {
      // ADDED Oct 2026 — the Treasurer can now reject a Payment Request
      // up until payment is released (see treasurerReject), so re-check
      // the live row first: this screen may be stale and still showing a
      // request that was rejected after it loaded.
      await loadAll(true);
      const live = requestsCache.find(r => r.RequestID === requestId);
      if (!live || live.Status !== 'Approved' || live.DisbursementStage !== 'PendingPayment') {
        throw new Error('This request is no longer awaiting payment (it may have been rejected by the Treasurer). Refresh to see its current status.');
      }
      const entry = await readExpenseRow(req.ExpenseTab, requestId);
      if (!entry) throw new Error('Expense Sheet entry not found');
      const updatedEntry = Object.assign({}, entry.row, { UDNumber: udNumber, Date: formatStampDate(new Date(releaseDate)), Bank: bank, Remarks: remarks });
      await MVOA.sheetsUpdateRow(req.ExpenseTab, entry.rowNumber, objToRow(EXPENSE_COLS, updatedEntry));
      await markPaid(requestId, udNumber, { releaseDate, remarks });
      await loadAll(true);
      render(container);
    } catch (e) {
      if (errEl) errEl.textContent = 'Could not release payment: ' + e.message;
    }
  }

  // ─── Disbursement Officer: record a Disbursement-Officer-procured
  // purchase (e.g. "Online Purchase") once it's been bought and paid for
  // — see ProcuredByDisbursement / DisbursementStage 'PendingProcurement'.
  // Unlike disbursePayment() above (the LAST step of the normal
  // pipeline), this is a MIDDLE step: it hands the invoice and payment
  // details to the Accountant so they can log the Expense Sheet entry —
  // the actual "Paid" close-out happens later, at treasurerApprove(),
  // reusing the reference recorded here.
  async function submitProcurement(requestId, scopeEl, container) {
    const req = requestsCache.find(r => r.RequestID === requestId);
    if (!req) return;
    const errEl = scopeEl.querySelector(`.fin-proc-error[data-request-id="${requestId}"]`);
    const bankSelect = scopeEl.querySelector(`.fin-proc-bank-select[data-request-id="${requestId}"]`);
    const refInput = scopeEl.querySelector(`.fin-proc-ref[data-request-id="${requestId}"]`);
    const dateInput = scopeEl.querySelector(`.fin-proc-date[data-request-id="${requestId}"]`);
    const bank = bankSelect ? bankSelect.value : '';
    const ref = refInput ? refInput.value.trim() : '';
    const dateVal = dateInput ? dateInput.value : '';
    const attachments = procurementPendingAttachments[requestId] || [];
    if (!attachments.length) { if (errEl) errEl.textContent = 'Please attach the vendor invoice.'; return; }
    if (!bank) { if (errEl) errEl.textContent = 'Please select which Bank this was paid from.'; return; }
    if (!ref) { if (errEl) errEl.textContent = 'Please enter a payment reference (UTR / Order ID / Card txn ref).'; return; }
    if (!dateVal) { if (errEl) errEl.textContent = 'Please enter the date this was paid.'; return; }
    try {
      const user = MVOA.getUser();
      const att = attachments[0];
      const invoiceUrl = await MVOA.uploadPhotoToDrive(att.file, `${requestId}_invoice_${att.name}`);
      const now = new Date().toISOString();
      // DisbursementStage goes back to blank — the exact same value that
      // routes any other Approved request to the Accountant's "needs an
      // Expense Sheet entry" queue (see needsExpenseEntry/needsExpenseEntryRows).
      // No special-casing needed there: this request now looks, to the
      // Accountant, just like any other Approved request — plus the
      // procurement details attached below, which openExpenseEntryDialog
      // surfaces to them.
      const updated = Object.assign({}, req, {
        ProcurementInvoiceURL: invoiceUrl, ProcurementBank: bank, ProcurementRef: ref,
        ProcurementDate: dateVal, ProcuredBy: user.name,
        DisbursementStage: '', StageEnteredAt: now, StageOpenedAt: ''
      });
      await MVOA.sheetsUpdateRow(TAB_REQUESTS, req.rowNumber, objToRow(REQUEST_COLS, updated));
      await MVOA.logAudit({ module: 'Finance', requestId, eventType: 'Online purchase recorded — sent to Accountant', comment: `${bank} · ${ref}`, statusAfter: '' });
      await loadAll(true);
      render(container);
    } catch (e) {
      if (errEl) errEl.textContent = 'Could not save: ' + e.message;
    }
  }

  // ─── Expense Sheet browser — month picker + read-only table ──
  function renderExpenseSheetBrowser(container) {
    const body = document.querySelector('#fin-view-body');
    const tabs = allKnownExpenseTabs();
    body.innerHTML = `
      <button id="fin-exp-browser-back" class="btn-secondary">← Back to Payments</button>
      <div style="margin:12px 0;">
        <label>Month
          <select id="fin-exp-browser-month">
            ${tabs.map(t => `<option value="${t}">${t.replace(EXPENSE_TAB_PREFIX,'')}</option>`).join('')}
          </select>
        </label>
      </div>
      <div id="fin-exp-browser-table"></div>
    `;
    body.querySelector('#fin-exp-browser-back').addEventListener('click', () => renderPayments(body, container));
    const monthSel = body.querySelector('#fin-exp-browser-month');
    const loadMonth = async () => {
      const tableEl = body.querySelector('#fin-exp-browser-table');
      tableEl.innerHTML = `<p class="muted">Loading…</p>`;
      let rows;
      try { rows = await MVOA.sheetsRead(monthSel.value); }
      catch (e) { tableEl.innerHTML = `<p class="muted">No entries yet for this month.</p>`; return; }
      if (rows.length <= 1) { tableEl.innerHTML = `<p class="muted">No entries yet for this month.</p>`; return; }
      // Display-only column selection/order for this read-only browser —
      // independent of EXPENSE_COLS, which stays untouched since it's the
      // actual physical column order of the live sheet (writes/reads
      // elsewhere still rely on it positionally). Nelson Check / Lakshman
      // Check are hidden from view here per explicit request. UDNumber
      // (the UTR/Cheque/UD reference) and Date (the Disbursement Officer's
      // payment-release date — distinct from Passed By/Approved By's own
      // dates) are moved to display together, right after Bank.
      const HIDDEN_COLS = new Set(['RequestID', 'NelsonCheck', 'LakshmanCheck', 'UDNumber', 'Date', 'Remarks']);
      const header = EXPENSE_COLS.filter(c => !HIDDEN_COLS.has(c));
      header.push('UDNumber', 'Date', 'Remarks');
      // Columns holding money — display with Indian comma grouping
      // (1,00,000 style: thousands, then lakhs/crores) rather than the
      // raw digit string.
      const AMOUNT_COLS = new Set(['GrossAmount', 'TDS', 'LessAdd', 'NetAmount']);
      // Columns storing a "Name · date" stamp — show name and date on
      // two separate lines within the same cell instead of one long line.
      const PERSON_DATE_COLS = new Set(['ApprovedBy', 'PassedBy']);
      const formatAmountPlain = n => {
        const num = Number(n);
        return isFinite(num) && n !== '' ? num.toLocaleString('en-IN', { maximumFractionDigits: 2 }) : '';
      };
      const cellHtml = (h, raw) => {
        if (AMOUNT_COLS.has(h)) return formatAmountPlain(raw);
        if (PERSON_DATE_COLS.has(h) && raw) return String(raw).split(' · ').map(escapeHtml).join('<br>');
        return escapeHtml(raw || '');
      };
      // Requested: keep the header row visible while scrolling down through
      // many months' worth of entries, and keep SlNo + Vendor visible while
      // scrolling right through the rest of the (wide) row — otherwise you
      // lose track of which row/vendor you're looking at. `position:sticky`
      // needs 3 things to actually work here: a bounded, scrollable ancestor
      // (the wrapping div below, not just overflow-x on the old flat div),
      // an explicit `left` offset for the 2nd sticky column (computed from
      // the 1st column's fixed width — sticky offsets aren't automatic),
      // and a solid background on every sticky cell (unstyled/transparent
      // sticky cells let the scrolled-under content show through). The
      // top-left corner cells (SlNo/Vendor header) stick in BOTH directions
      // at once and need the highest z-index so they stay above cells that
      // are only sticky one way.
      const STICKY_COL_WIDTH = { SlNo: 60, Vendor: 150 };
      const stickyLeftFor = (h) => h === 'SlNo' ? 0 : h === 'Vendor' ? STICKY_COL_WIDTH.SlNo : null;
      const cellStyle = (h, isHeader) => {
        const left = stickyLeftFor(h);
        const width = STICKY_COL_WIDTH[h] ? `width:${STICKY_COL_WIDTH[h]}px;` : '';
        if (left === null) return `text-align:center;${width}${isHeader ? 'position:sticky;top:0;z-index:2;background:#eef1f5;' : ''}`;
        // Sticky column (SlNo/Vendor): header cells stick top+left (z-index 3,
        // above everything); body cells stick left only (z-index 1, above
        // plain scrolling cells but below the sticky header).
        return `text-align:center;${width}position:sticky;left:${left}px;${isHeader ? 'top:0;z-index:3;background:#eef1f5;' : 'z-index:1;background:#fff;'}`;
      };
      tableEl.innerHTML = `
        <div style="max-height:70vh;overflow:auto;">
          <table class="mvoa-table" style="min-width:900px;text-align:center;border-collapse:separate;border-spacing:0;">
            <thead><tr>${header.map(h => `<th style="${cellStyle(h, true)}">${h}</th>`).join('')}</tr></thead>
            <tbody>${rows.slice(1).map(r => {
              const obj = rowToObj(EXPENSE_COLS, r, 0);
              // Payments released before the Remarks column existed have
              // their remarks only on the request itself — show those too.
              if (!obj.Remarks) {
                const rq = requestsCache.find(x => x.RequestID === obj.RequestID);
                if (rq && rq.PaymentRemarks) obj.Remarks = rq.PaymentRemarks;
              }
              return `<tr>${header.map(h => `<td style="${cellStyle(h, false)}">${cellHtml(h, obj[h])}</td>`).join('')}</tr>`;
            }).join('')}</tbody>
          </table>
        </div>`;
    };
    monthSel.addEventListener('change', loadMonth);
    loadMonth();
  }

  return { mount };
})();
