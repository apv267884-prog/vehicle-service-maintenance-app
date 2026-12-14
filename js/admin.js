/**
 * js/admin.js
 * ---------------------------------------------------------------------------
 * Station Admin Dashboard Logic for Vehicle Service and Maintenance Management
 * System (Walk-In Operations):
 * - Protected by RBAC (only role === "admin" may access)
 * - Real-time `onSnapshot` listeners for jobCards, bills, vehicles, and users
 * - Direct walk-in Job Card intake + Vehicle registration/update via writeBatch
 * - Job card editing + Mechanic assignment (users where role == "mechanic")
 * - Itemized INR invoice generation from Completed job cards (`bills`)
 * - Payment status toggle (`Pending` <-> `Paid`)
 * - Final delivery approval (`Completed` -> `Delivered` after billing)
 * - Job card deletion (with linked bill cleanup)
 * - Optional Demo Data Seeding helper for demonstration
 */

import {
  collection,
  doc,
  onSnapshot,
  setDoc,
  updateDoc,
  deleteDoc,
  writeBatch,
  serverTimestamp
} from "https://www.gstatic.com/firebasejs/10.14.1/firebase-firestore.js";
import { db } from "./firebase-config.js";
import { protectDashboardPage } from "./auth.js";
import {
  escapeHtml,
  formatINR,
  formatMileage,
  formatDisplayDate,
  todayISO,
  calculateNextService,
  getMaintenanceReminder,
  getJobStatusBadge,
  getPaymentBadge,
  showToast,
  buildReceiptHtml,
  printCurrentReceipt,
  downloadReceiptFile
} from "./utils.js";

let currentUser = null;
let allJobCards = [];
let allBills = [];
let allVehicles = [];
let allUsers = [];
let activeJobFilter = "ALL";
let activeReceiptContext = null;
let pendingEstimateParts = [];
let pendingOtherServices = [];
let pendingBillItems = [];

// Bootstrap modal instances
let newJobCardModal = null;
let editJobCardModal = null;
let assignModal = null;
let generateBillModal = null;
let receiptModal = null;

async function initAdminDashboard() {
  try {
    const session = await protectDashboardPage("admin");
    currentUser = session.user;

    newJobCardModal = new window.bootstrap.Modal(document.getElementById("newJobCardModal"));
    editJobCardModal = new window.bootstrap.Modal(document.getElementById("editJobCardModal"));
    assignModal = new window.bootstrap.Modal(document.getElementById("assignMechanicModal"));
    generateBillModal = new window.bootstrap.Modal(document.getElementById("generateBillModal"));
    receiptModal = new window.bootstrap.Modal(document.getElementById("receiptModal"));

    bindEventHandlers();
    startRealtimeListeners();
  } catch (err) {
    console.error("Failed to initialize Admin Dashboard:", err);
  }
}

/**
 * Starts real-time Firestore listeners across all 4 operational collections.
 */
function startRealtimeListeners() {
  // 1. Job Cards
  onSnapshot(
    collection(db, "jobCards"),
    (snap) => {
      allJobCards = snap.docs.map((d) => ({ id: d.id, ...d.data() }));
      allJobCards.sort((a, b) => (b.createdAt?.toMillis?.() || 0) - (a.createdAt?.toMillis?.() || 0));
      renderJobCardsTable();
      updateAdminKpis();
    },
    (err) => showToast("Error syncing job cards: " + err.message, "danger")
  );

  // 2. Bills / Invoices
  onSnapshot(
    collection(db, "bills"),
    (snap) => {
      allBills = snap.docs.map((d) => ({ id: d.id, ...d.data() }));
      allBills.sort((a, b) => (b.createdAt?.toMillis?.() || 0) - (a.createdAt?.toMillis?.() || 0));
      renderJobCardsTable();
      renderBillsTable();
      updateAdminKpis();
    },
    (err) => showToast("Error syncing bills: " + err.message, "danger")
  );

  // 3. Vehicles
  onSnapshot(
    collection(db, "vehicles"),
    (snap) => {
      allVehicles = snap.docs.map((d) => ({ id: d.id, ...d.data() }));
      allVehicles.sort((a, b) => (a.regNumber || "").localeCompare(b.regNumber || ""));
      renderVehiclesTable();
      updateAdminKpis();
    },
    (err) => showToast("Error syncing vehicles: " + err.message, "danger")
  );

  // 4. Users (Mechanics and Admins)
  onSnapshot(
    collection(db, "users"),
    (snap) => {
      allUsers = snap.docs.map((d) => ({ id: d.id, ...d.data() }));
      allUsers.sort((a, b) => (a.name || "").localeCompare(b.name || ""));
      renderUsersTable();
    },
    (err) => showToast("Error syncing users: " + err.message, "danger")
  );
}

/**
 * Updates Admin Overview KPI cards.
 */
function updateAdminKpis() {
  document.getElementById("admin-kpi-pending").textContent = allJobCards.filter(
    (j) => j.status === "Pending"
  ).length;

  document.getElementById("admin-kpi-active").textContent = allJobCards.filter(
    (j) => j.status === "In Service" || j.status === "Completed"
  ).length;

  const paidRevenue = allBills
    .filter((b) => b.paymentStatus === "Paid")
    .reduce((sum, b) => sum + (Number(b.totalAmount) || 0), 0);
  document.getElementById("admin-kpi-revenue").textContent = formatINR(paidRevenue);

  document.getElementById("admin-kpi-vehicles").textContent = allVehicles.length;
}

/**
 * Returns the list of users with `role === "mechanic"`.
 */
function getAvailableMechanics() {
  return allUsers.filter((u) => u.role === "mechanic");
}

function getCustomerLabel(record) {
  return record.customerName || record.ownerName || "Walk-In Customer";
}

/**
 * Populates the mechanic selector inside the New Walk-In Job Card modal.
 */
function populateNewJobMechanicSelect() {
  const select = document.getElementById("job-mechanic-select");
  const mechanics = getAvailableMechanics();

  select.innerHTML =
    `<option value="">Leave unassigned (Pending)</option>` +
    mechanics
      .map(
        (m) =>
          `<option value="${escapeHtml(m.uid)}">${escapeHtml(m.name)} (${escapeHtml(
            m.phone || m.email
          )})</option>`
      )
      .join("");
}

/**
 * Renders editable estimated part rows inside the New Walk-In Job Card modal.
 */
function renderJobEstimatePartRows() {
  const container = document.getElementById("job-est-parts-container");
  if (!container) return;

  if (pendingEstimateParts.length === 0) {
    container.innerHTML = `<div class="text-slate-500 small">No parts added yet. Click "Add Part" to list parts to replace.</div>`;
    updateJobEstimateTotalPreview();
    return;
  }

  container.innerHTML = pendingEstimateParts
    .map(
      (item, idx) => `
      <div class="row g-2 align-items-center job-est-part-row" data-index="${idx}">
        <div class="col-7">
          <input type="text" class="form-control form-control-sm job-est-part-name" placeholder="Part to replace (e.g., Brake Pads)" value="${escapeHtml(
            item.name
          )}" />
        </div>
        <div class="col-4">
          <div class="input-group input-group-sm">
            <span class="input-group-text">₹</span>
            <input type="number" class="form-control job-est-part-cost" min="0" step="1" value="${escapeHtml(
              item.cost
            )}" />
          </div>
        </div>
        <div class="col-1 text-end">
          <button type="button" class="btn btn-outline-danger btn-sm remove-job-est-part-btn" title="Remove part">
            <i class="bi bi-x-lg"></i>
          </button>
        </div>
      </div>`
    )
    .join("");

  updateJobEstimateTotalPreview();
}

/**
 * Renders editable Other Service / Repair rows (e.g., Greasing, Oiling, Washing)
 * inside the New Walk-In Job Card modal.
 */
function renderJobOtherServiceRows() {
  const container = document.getElementById("job-other-services-container");
  if (!container) return;

  if (pendingOtherServices.length === 0) {
    container.innerHTML = `<div class="text-slate-500 small">No extra service charges added. Click "Add Service" for washing, greasing, oiling, etc.</div>`;
    updateJobEstimateTotalPreview();
    return;
  }

  container.innerHTML = pendingOtherServices
    .map(
      (item, idx) => `
      <div class="row g-2 align-items-center job-other-service-row" data-index="${idx}">
        <div class="col-7">
          <input type="text" class="form-control form-control-sm job-other-service-name" placeholder="Service (e.g., Washing, Greasing, Oiling)" value="${escapeHtml(
            item.name
          )}" />
        </div>
        <div class="col-4">
          <div class="input-group input-group-sm">
            <span class="input-group-text">₹</span>
            <input type="number" class="form-control job-other-service-cost" min="0" step="1" value="${escapeHtml(
              item.cost
            )}" />
          </div>
        </div>
        <div class="col-1 text-end">
          <button type="button" class="btn btn-outline-danger btn-sm remove-job-other-service-btn" title="Remove service">
            <i class="bi bi-x-lg"></i>
          </button>
        </div>
      </div>`
    )
    .join("");

  updateJobEstimateTotalPreview();
}

function updateJobEstimateTotalPreview() {
  const previewEl = document.getElementById("job-est-total-preview");
  if (!previewEl) return;
  const partsTotal = pendingEstimateParts.reduce((sum, p) => sum + (Number(p.cost) || 0), 0);
  const otherServicesTotal = pendingOtherServices.reduce(
    (sum, s) => sum + (Number(s.cost) || 0),
    0
  );
  const laborTotal = Number(document.getElementById("job-est-labor")?.value) || 0;
  previewEl.textContent = formatINR(partsTotal + otherServicesTotal + laborTotal);
}

/**
 * Opens the New Walk-In Job Card intake modal.
 */
function openNewJobCardModal() {
  document.getElementById("new-jobcard-form").reset();
  pendingEstimateParts = [];
  pendingOtherServices = [];
  renderJobEstimatePartRows();
  renderJobOtherServiceRows();
  populateNewJobMechanicSelect();
  newJobCardModal.show();
}

/**
 * Opens the Edit Job Card modal pre-filled with existing job card details.
 */
function openEditJobCardModal(jobCardId) {
  const job = allJobCards.find((j) => (j.jobCardId || j.id) === jobCardId);
  if (!job) return;

  const mechanics = getAvailableMechanics();
  const mechSelect = document.getElementById("edit-job-mechanic-select");
  mechSelect.innerHTML =
    `<option value="">Unassigned</option>` +
    mechanics
      .map(
        (m) =>
          `<option value="${escapeHtml(m.uid)}">${escapeHtml(m.name)} (${escapeHtml(
            m.phone || m.email
          )})</option>`
      )
      .join("");

  document.getElementById("edit-jobcard-id").value = job.jobCardId || job.id;
  document.getElementById("edit-job-subtitle").textContent = `${job.regNumber} — ${job.makeModel}`;
  document.getElementById("edit-job-customer-name").value = getCustomerLabel(job);
  document.getElementById("edit-job-customer-phone").value = job.customerPhone || "";
  document.getElementById("edit-job-reg-number").value = job.regNumber || "";
  document.getElementById("edit-job-make-model").value = job.makeModel || "";
  mechSelect.value = job.mechanicId || "";
  document.getElementById("edit-job-labor").value = Number(job.laborCharge) || 0;
  document.getElementById("edit-job-complaint").value = job.complaint || "";

  editJobCardModal.show();
}

/**
 * Renders the Job Cards & Dispatch table with contextual Admin actions.
 */
function renderJobCardsTable() {
  const tbody = document.getElementById("admin-jobs-tbody");
  const filtered =
    activeJobFilter === "ALL"
      ? allJobCards
      : allJobCards.filter((j) => j.status === activeJobFilter);

  if (filtered.length === 0) {
    tbody.innerHTML = `<tr><td colspan="6" class="text-center text-slate-500 py-4">No job cards match the selected filter.</td></tr>`;
    return;
  }

  tbody.innerHTML = filtered
    .map((job) => {
      const cardId = job.jobCardId || job.id;
      const parts = Array.isArray(job.partsUsed) ? job.partsUsed : [];
      const otherServices = Array.isArray(job.otherServices) ? job.otherServices : [];
      const partsCost = parts.reduce((sum, p) => sum + (Number(p.cost) || 0), 0);
      const otherCost = otherServices.reduce((sum, s) => sum + (Number(s.cost) || 0), 0);
      const totalEst = partsCost + otherCost + (Number(job.laborCharge) || 0);
      const existingBill = allBills.find((b) => b.jobCardId === cardId);
      const customerName = getCustomerLabel(job);

      const editBtnHtml = `
        <button type="button" class="btn btn-outline-primary btn-sm edit-job-btn" data-id="${escapeHtml(
          cardId
        )}" title="Edit Job Card">
          <i class="bi bi-pencil"></i>
        </button>`;

      const deleteBtnHtml = `
        <button type="button" class="btn btn-outline-danger btn-sm delete-job-btn" data-id="${escapeHtml(
          cardId
        )}" title="Delete Job Card">
          <i class="bi bi-trash"></i>
        </button>`;

      let actionsHtml = "";
      if (job.status === "Pending") {
        actionsHtml = `
          <div class="d-flex justify-content-end gap-1 flex-wrap">
            <button type="button" class="btn btn-primary btn-sm assign-mech-btn" data-id="${escapeHtml(cardId)}">
              <i class="bi bi-person-check me-1"></i> ${job.mechanicId ? "Reassign" : "Assign Mechanic"}
            </button>
            ${editBtnHtml}
            ${deleteBtnHtml}
          </div>`;
      } else if (job.status === "In Service") {
        actionsHtml = `
          <div class="d-flex justify-content-end align-items-center gap-2 flex-wrap">
            <span class="text-slate-500 small">In Progress by Mechanic</span>
            ${editBtnHtml}
            ${deleteBtnHtml}
          </div>`;
      } else if (job.status === "Completed") {
        if (!existingBill) {
          actionsHtml = `
            <div class="d-flex justify-content-end gap-1 flex-wrap">
              <button type="button" class="btn btn-success btn-sm generate-bill-btn" data-id="${escapeHtml(
                cardId
              )}">
                <i class="bi bi-receipt me-1"></i> Generate Invoice
              </button>
              ${editBtnHtml}
              ${deleteBtnHtml}
            </div>`;
        } else {
          actionsHtml = `
            <div class="d-flex justify-content-end gap-1 flex-wrap">
              <button type="button" class="btn btn-outline-secondary btn-sm preview-bill-btn" data-bill-id="${escapeHtml(
                existingBill.billId
              )}">
                Invoice
              </button>
              <button type="button" class="btn btn-dark btn-sm mark-delivered-btn" data-id="${escapeHtml(
                cardId
              )}">
                <i class="bi bi-check2-all me-1"></i> Mark Delivered
              </button>
              ${editBtnHtml}
              ${deleteBtnHtml}
            </div>`;
        }
      } else if (job.status === "Delivered") {
        actionsHtml = `
          <div class="d-flex justify-content-end gap-1 flex-wrap">
            ${
              existingBill
                ? `<button type="button" class="btn btn-outline-secondary btn-sm preview-bill-btn" data-bill-id="${escapeHtml(
                    existingBill.billId
                  )}"><i class="bi bi-receipt me-1"></i> View Invoice</button>`
                : `<span class="text-slate-500 small align-self-center me-1">Delivered</span>`
            }
            ${editBtnHtml}
            ${deleteBtnHtml}
          </div>`;
      }

      return `
        <tr>
          <td>
            <div class="fw-bold">${escapeHtml(job.makeModel)}</div>
            <div class="small">
              <span class="badge bg-light text-dark border mono-code">${escapeHtml(job.regNumber)}</span>
              <span class="text-slate-600 ms-1">${escapeHtml(customerName)}</span>
              ${
                job.customerPhone
                  ? `<span class="text-slate-500 ms-1">&bull; ${escapeHtml(job.customerPhone)}</span>`
                  : ""
              }
            </div>
          </td>
          <td style="max-width: 280px;">
            <div class="small fw-medium text-truncate" title="${escapeHtml(job.complaint)}">${escapeHtml(
        job.complaint
      )}</div>
            <div class="small text-slate-500">${formatMileage(job.currentMileage)}</div>
          </td>
          <td>
            ${
              job.mechanicId
                ? `<span class="fw-semibold small">${escapeHtml(job.mechanicName)}</span>`
                : `<span class="badge bg-danger-subtle text-danger-emphasis border border-danger-subtle">Unassigned</span>`
            }
          </td>
          <td class="small">
            <div>${parts.length} part(s) &bull; ${otherServices.length} service(s) &bull; Labor ${formatINR(
        job.laborCharge
      )}</div>
            <div class="fw-semibold">${formatINR(totalEst)}</div>
          </td>
          <td>${getJobStatusBadge(job.status)}</td>
          <td class="text-end">${actionsHtml}</td>
        </tr>`;
    })
    .join("");

  tbody.querySelectorAll(".assign-mech-btn").forEach((btn) => {
    btn.addEventListener("click", () => openAssignMechanicModal(btn.dataset.id));
  });
  tbody.querySelectorAll(".edit-job-btn").forEach((btn) => {
    btn.addEventListener("click", () => openEditJobCardModal(btn.dataset.id));
  });
  tbody.querySelectorAll(".generate-bill-btn").forEach((btn) => {
    btn.addEventListener("click", () => openGenerateBillModal(btn.dataset.id));
  });
  tbody.querySelectorAll(".mark-delivered-btn").forEach((btn) => {
    btn.addEventListener("click", () => markJobDelivered(btn.dataset.id, btn));
  });
  tbody.querySelectorAll(".preview-bill-btn").forEach((btn) => {
    btn.addEventListener("click", () => openReceiptPreview(btn.dataset.billId));
  });
  tbody.querySelectorAll(".delete-job-btn").forEach((btn) => {
    btn.addEventListener("click", () => deleteJobCard(btn.dataset.id, btn));
  });
}

/**
 * Deletes a job card (and any linked bill in Firestore).
 */
async function deleteJobCard(jobCardId, buttonEl) {
  const job = allJobCards.find((j) => (j.jobCardId || j.id) === jobCardId);
  if (!job) return;

  const linkedBill = allBills.find((b) => b.jobCardId === jobCardId);
  const confirmMsg = linkedBill
    ? `Delete job card for ${job.regNumber} AND its linked invoice (${linkedBill.billId})? This cannot be undone.`
    : `Delete job card for ${job.regNumber} (${getCustomerLabel(job)})? This cannot be undone.`;

  if (!window.confirm(confirmMsg)) return;

  if (buttonEl) buttonEl.disabled = true;

  try {
    if (linkedBill) {
      const batch = writeBatch(db);
      batch.delete(doc(db, "jobCards", jobCardId));
      batch.delete(doc(db, "bills", linkedBill.billId || linkedBill.id));
      await batch.commit();
      showToast("Job card and linked invoice deleted.", "success");
    } else {
      await deleteDoc(doc(db, "jobCards", jobCardId));
      showToast("Job card deleted.", "success");
    }
  } catch (err) {
    showToast("Failed to delete job card: " + err.message, "danger");
    if (buttonEl) buttonEl.disabled = false;
  }
}

/**
 * Renders the Billing & Invoices table with Payment Status toggle.
 */
function renderBillsTable() {
  const tbody = document.getElementById("admin-bills-tbody");
  if (allBills.length === 0) {
    tbody.innerHTML = `<tr><td colspan="7" class="text-center text-slate-500 py-4">No invoices generated yet. Complete a job card first.</td></tr>`;
    return;
  }

  tbody.innerHTML = allBills
    .map((bill) => {
      const itemsCount = Array.isArray(bill.items) ? bill.items.length : 0;
      const isPaid = bill.paymentStatus === "Paid";

      return `
        <tr>
          <td class="mono-code fw-semibold">${escapeHtml(bill.billId)}</td>
          <td><span class="badge bg-light text-dark border mono-code">${escapeHtml(bill.regNumber)}</span></td>
          <td>${escapeHtml(getCustomerLabel(bill))}</td>
          <td class="small">${itemsCount} item(s) + ${formatINR(bill.laborCharge)} labor</td>
          <td class="fw-bold">${formatINR(bill.totalAmount)}</td>
          <td>${getPaymentBadge(bill.paymentStatus)}</td>
          <td class="text-end">
            <div class="d-flex justify-content-end gap-1 flex-wrap">
              <button class="btn btn-sm ${
                isPaid ? "btn-outline-warning" : "btn-outline-success"
              } toggle-payment-btn" data-id="${escapeHtml(bill.billId)}" data-next="${
        isPaid ? "Pending" : "Paid"
      }">
                ${isPaid ? "Mark Pending" : "Mark Paid"}
              </button>
              <button class="btn btn-outline-primary btn-sm preview-bill-btn" data-bill-id="${escapeHtml(
                bill.billId
              )}">
                <i class="bi bi-printer"></i>
              </button>
            </div>
          </td>
        </tr>`;
    })
    .join("");

  tbody.querySelectorAll(".toggle-payment-btn").forEach((btn) => {
    btn.addEventListener("click", async () => {
      btn.disabled = true;
      try {
        await updateDoc(doc(db, "bills", btn.dataset.id), {
          paymentStatus: btn.dataset.next
        });
        showToast(`Invoice marked as ${btn.dataset.next}.`, "success");
      } catch (err) {
        showToast("Failed to update payment status: " + err.message, "danger");
        btn.disabled = false;
      }
    });
  });

  tbody.querySelectorAll(".preview-bill-btn").forEach((btn) => {
    btn.addEventListener("click", () => openReceiptPreview(btn.dataset.billId));
  });
}

/**
 * Renders all registered vehicles with automated reminder flags.
 */
function renderVehiclesTable() {
  const tbody = document.getElementById("admin-vehicles-tbody");
  if (allVehicles.length === 0) {
    tbody.innerHTML = `<tr><td colspan="6" class="text-center text-slate-500 py-4">No vehicles registered yet.</td></tr>`;
    return;
  }

  tbody.innerHTML = allVehicles
    .map((v) => {
      const rem = getMaintenanceReminder(v);
      return `
        <tr>
          <td><span class="badge bg-light text-dark border mono-code fw-bold">${escapeHtml(
            v.regNumber
          )}</span></td>
          <td>
            <div class="fw-semibold">${escapeHtml(v.makeModel)}</div>
            <div class="small text-slate-500">${escapeHtml(v.vehicleType)}</div>
          </td>
          <td>
            <div>${escapeHtml(getCustomerLabel(v))}</div>
            ${v.customerPhone ? `<div class="small text-slate-500">${escapeHtml(v.customerPhone)}</div>` : ""}
          </td>
          <td>${formatMileage(v.currentMileage)}</td>
          <td class="small">
            <div>${formatMileage(v.nextServiceDueMileage)}</div>
            <div class="text-slate-500">${formatDisplayDate(v.nextServiceDueDate)}</div>
          </td>
          <td>
            <span class="badge badge-status ${rem.badgeClass}">
              <i class="bi ${rem.icon} me-1"></i>${escapeHtml(rem.status)}
            </span>
            <div class="small text-slate-500 mt-1">${escapeHtml(rem.reason)}</div>
          </td>
        </tr>`;
    })
    .join("");
}

/**
 * Renders the Staff directory from Firestore `users`.
 */
function renderUsersTable() {
  const tbody = document.getElementById("admin-users-tbody");
  if (allUsers.length === 0) {
    tbody.innerHTML = `<tr><td colspan="5" class="text-center text-slate-500 py-4">No staff records found.</td></tr>`;
    return;
  }

  const roleBadgeMap = {
    mechanic: "bg-info-subtle text-info-emphasis border border-info-subtle",
    admin: "bg-dark text-white"
  };

  tbody.innerHTML = allUsers
    .map(
      (u) => `
      <tr>
        <td class="fw-semibold">${escapeHtml(u.name)}</td>
        <td>${escapeHtml(u.email)}</td>
        <td>${escapeHtml(u.phone || "—")}</td>
        <td>
          <span class="badge badge-status ${roleBadgeMap[u.role] || "bg-light text-dark"}">
            ${escapeHtml((u.role || "").toUpperCase())}
          </span>
        </td>
        <td class="small text-slate-500">${formatDisplayDate(u.createdAt)}</td>
      </tr>`
    )
    .join("");
}

/**
 * Opens Assign Mechanic modal populated with users where role == "mechanic".
 */
function openAssignMechanicModal(jobCardId) {
  const job = allJobCards.find((j) => (j.jobCardId || j.id) === jobCardId);
  if (!job) return;

  const mechanics = getAvailableMechanics();
  const select = document.getElementById("assign-mechanic-select");

  if (mechanics.length === 0) {
    select.innerHTML = `<option value="">No mechanics registered yet</option>`;
    showToast("Register at least one Mechanic account first to assign jobs.", "warning");
  } else {
    select.innerHTML =
      `<option value="">Choose a mechanic...</option>` +
      mechanics
        .map(
          (m) =>
            `<option value="${escapeHtml(m.uid)}">${escapeHtml(m.name)} (${escapeHtml(
              m.phone || m.email
            )})</option>`
        )
        .join("");
    if (job.mechanicId) select.value = job.mechanicId;
  }

  document.getElementById("assign-jobcard-id").value = job.jobCardId || job.id;
  document.getElementById("assign-job-summary").innerHTML = `
    <div><strong>Vehicle:</strong> ${escapeHtml(job.regNumber)} — ${escapeHtml(job.makeModel)}</div>
    <div><strong>Customer:</strong> ${escapeHtml(getCustomerLabel(job))}</div>
    <div><strong>Work Notes:</strong> ${escapeHtml(job.complaint)}</div>
  `;

  assignModal.show();
}

/**
 * Renders editable spare part rows inside the Generate Invoice modal.
 */
function renderBillPartRows() {
  const container = document.getElementById("bill-parts-container");
  if (!container) return;

  if (pendingBillItems.length === 0) {
    container.innerHTML = `<div class="text-slate-500 small">No spare parts added. Click "Add Part" to include parts.</div>`;
    updateBillGrandTotalPreview();
    return;
  }

  container.innerHTML = pendingBillItems
    .map(
      (item, idx) => `
      <div class="row g-2 align-items-center bill-part-row" data-index="${idx}">
        <div class="col-7">
          <input type="text" class="form-control form-control-sm bill-part-desc" placeholder="Part or service item" value="${escapeHtml(
            item.description
          )}" />
        </div>
        <div class="col-4">
          <div class="input-group input-group-sm">
            <span class="input-group-text">₹</span>
            <input type="number" class="form-control bill-part-amount" min="0" step="1" value="${escapeHtml(
              item.amount
            )}" />
          </div>
        </div>
        <div class="col-1 text-end">
          <button type="button" class="btn btn-outline-danger btn-sm remove-bill-part-btn" title="Remove item">
            <i class="bi bi-x-lg"></i>
          </button>
        </div>
      </div>`
    )
    .join("");

  container.querySelectorAll(".bill-part-desc").forEach((input, idx) => {
    input.addEventListener("input", () => {
      pendingBillItems[idx].description = input.value;
    });
  });

  container.querySelectorAll(".bill-part-amount").forEach((input, idx) => {
    input.addEventListener("input", () => {
      pendingBillItems[idx].amount = Number(input.value) || 0;
      updateBillGrandTotalPreview();
    });
  });

  container.querySelectorAll(".remove-bill-part-btn").forEach((btn, idx) => {
    btn.addEventListener("click", () => {
      pendingBillItems.splice(idx, 1);
      renderBillPartRows();
    });
  });

  updateBillGrandTotalPreview();
}

/**
 * Opens Generate Itemized Invoice modal from a Completed job card,
 * pre-filling estimated parts, other services (washing/greasing/oiling), and labor.
 */
function openGenerateBillModal(jobCardId) {
  const job = allJobCards.find((j) => (j.jobCardId || j.id) === jobCardId);
  if (!job || job.status !== "Completed") {
    showToast("Invoices can only be generated for Completed job cards.", "warning");
    return;
  }

  const cardId = job.jobCardId || job.id;
  const alreadyBilled = allBills.some((b) => b.jobCardId === cardId);
  if (alreadyBilled) {
    showToast("An invoice has already been generated for this job card.", "info");
    return;
  }

  document.getElementById("bill-jobcard-id").value = cardId;
  document.getElementById("bill-job-meta").innerHTML = `
    <div class="d-flex flex-wrap justify-content-between gap-2">
      <div><strong>Vehicle:</strong> ${escapeHtml(job.regNumber)} (${escapeHtml(job.makeModel)})</div>
      <div><strong>Customer:</strong> ${escapeHtml(getCustomerLabel(job))}</div>
      <div><strong>Mechanic:</strong> ${escapeHtml(job.mechanicName || "—")}</div>
    </div>
    ${
      job.mechanicNotes
        ? `<div class="mt-2 pt-2 border-top"><strong>Mechanic Work Notes:</strong> ${escapeHtml(
            job.mechanicNotes
          )}</div>`
        : ""
    }
  `;

  const parts = Array.isArray(job.partsUsed) ? job.partsUsed : [];
  const otherServices = Array.isArray(job.otherServices) ? job.otherServices : [];
  pendingBillItems = [
    ...parts.map((p) => ({
      description: p.name || p.description || "Spare Part",
      amount: Number(p.cost ?? p.amount) || 0
    })),
    ...otherServices.map((s) => ({
      description: s.name || "Service Charge",
      amount: Number(s.cost) || 0
    }))
  ];

  renderBillPartRows();
  document.getElementById("bill-labor-input").value = Number(job.laborCharge) || 0;
  document.getElementById("bill-payment-status").value = "Pending";
  updateBillGrandTotalPreview();
  generateBillModal.show();
}

function updateBillGrandTotalPreview() {
  const partsSubtotal = pendingBillItems.reduce((sum, i) => sum + (Number(i.amount) || 0), 0);
  const labor = Number(document.getElementById("bill-labor-input").value) || 0;
  document.getElementById("bill-grand-total-preview").textContent = formatINR(partsSubtotal + labor);
}

/**
 * Transitions a `Completed` job card to `Delivered` ONLY after billing exists.
 */
async function markJobDelivered(jobCardId, buttonEl) {
  const job = allJobCards.find((j) => (j.jobCardId || j.id) === jobCardId);
  const hasBill = allBills.some((b) => b.jobCardId === jobCardId);

  if (!job || job.status !== "Completed") {
    showToast("Only Completed jobs can be marked Delivered.", "warning");
    return;
  }
  if (!hasBill) {
    showToast("Please generate an invoice before marking the job as Delivered.", "warning");
    return;
  }

  buttonEl.disabled = true;
  try {
    await updateDoc(doc(db, "jobCards", jobCardId), {
      status: "Delivered",
      updatedAt: serverTimestamp()
    });
    showToast("Vehicle marked as Delivered!", "success");
  } catch (err) {
    showToast("Could not update status: " + err.message, "danger");
    buttonEl.disabled = false;
  }
}

/**
 * Opens the shared itemized receipt modal for previewing/printing.
 */
function openReceiptPreview(billId) {
  const bill = allBills.find((b) => b.billId === billId);
  if (!bill) return;
  const linkedJob = allJobCards.find((j) => (j.jobCardId || j.id) === bill.jobCardId) || null;
  activeReceiptContext = { bill, jobCard: linkedJob };
  document.getElementById("receipt-modal-body").innerHTML = buildReceiptHtml(bill, linkedJob);
  receiptModal.show();
}

/**
 * Optional Demo Data Seeding Helper for demonstration:
 * Seeds walk-in sample vehicles, jobCards across statuses, and a maintenanceLog
 * using a Firestore writeBatch with safe defaults.
 */
async function seedDemoData() {
  const btn = document.getElementById("seed-demo-btn");
  btn.disabled = true;
  btn.innerHTML = '<span class="spinner-border spinner-border-sm me-1"></span>Seeding...';

  try {
    const batch = writeBatch(db);
    const today = todayISO();

    const realMechanic = allUsers.find((u) => u.role === "mechanic");
    const demoMechId = realMechanic ? realMechanic.uid : "demo_mechanic_01";
    const demoMechName = realMechanic ? realMechanic.name : "Vikram Patil (Demo)";

    if (!realMechanic) {
      batch.set(doc(db, "users", demoMechId), {
        uid: demoMechId,
        name: demoMechName,
        email: "vikram.demo@servicecenter.local",
        phone: "9820044556",
        role: "mechanic",
        createdAt: serverTimestamp()
      });
    }

    const veh1Ref = doc(db, "vehicles", "demo_veh_creta");
    const veh1Schedule = calculateNextService("2026-06-01", 30000);
    batch.set(veh1Ref, {
      vehicleId: veh1Ref.id,
      ownerId: null,
      customerName: "Rohan Deshmukh (Walk-In)",
      customerPhone: "9820011223",
      ownerName: "Rohan Deshmukh (Walk-In)",
      regNumber: "MH-06-AB-1234",
      makeModel: "Hyundai Creta SX (2023)",
      vehicleType: "SUV / MUV",
      currentMileage: 34750,
      lastServiceDate: "2026-06-01",
      lastServiceMileage: 30000,
      ...veh1Schedule
    });

    const veh2Ref = doc(db, "vehicles", "demo_veh_swift");
    const veh2Schedule = calculateNextService(today, 22400);
    batch.set(veh2Ref, {
      vehicleId: veh2Ref.id,
      ownerId: null,
      customerName: "Ananya Kulkarni (Walk-In)",
      customerPhone: "9820033445",
      ownerName: "Ananya Kulkarni (Walk-In)",
      regNumber: "MH-06-CD-5678",
      makeModel: "Maruti Suzuki Swift ZXi",
      vehicleType: "Car / Sedan",
      currentMileage: 22400,
      lastServiceDate: today,
      lastServiceMileage: 22400,
      ...veh2Schedule
    });

    const job1Ref = doc(db, "jobCards", "demo_job_pending");
    batch.set(job1Ref, {
      jobCardId: job1Ref.id,
      vehicleId: veh1Ref.id,
      ownerId: null,
      regNumber: "MH-06-AB-1234",
      makeModel: "Hyundai Creta SX (2023)",
      customerName: "Rohan Deshmukh (Walk-In)",
      customerPhone: "9820011223",
      ownerName: "Rohan Deshmukh (Walk-In)",
      mechanicId: "",
      mechanicName: "Unassigned",
      complaint: "35,000 km periodic service + front brake pad squeaking check",
      tasks: [],
      currentMileage: 34750,
      status: "Pending",
      mechanicNotes: "",
      partsUsed: [{ name: "Front Brake Pad Set", cost: 2800 }],
      otherServices: [{ name: "Chassis Greasing & Washing", cost: 450 }],
      laborCharge: 900,
      createdBy: currentUser?.uid || "",
      createdAt: serverTimestamp(),
      updatedAt: serverTimestamp()
    });

    const job2Ref = doc(db, "jobCards", "demo_job_completed");
    batch.set(job2Ref, {
      jobCardId: job2Ref.id,
      vehicleId: veh2Ref.id,
      ownerId: null,
      regNumber: "MH-06-CD-5678",
      makeModel: "Maruti Suzuki Swift ZXi",
      customerName: "Ananya Kulkarni (Walk-In)",
      customerPhone: "9820033445",
      ownerName: "Ananya Kulkarni (Walk-In)",
      mechanicId: demoMechId,
      mechanicName: demoMechName,
      complaint: "Annual engine oil change, AC filter cleaning, and wheel alignment",
      tasks: [],
      currentMileage: 22400,
      status: "Completed",
      mechanicNotes: "Replaced 5W-30 synthetic oil, oil filter, cabin AC filter, and aligned wheels.",
      partsUsed: [
        { name: "5W-30 Fully Synthetic Engine Oil (4L)", cost: 2450 },
        { name: "OEM Oil Filter", cost: 420 },
        { name: "Cabin AC Air Filter", cost: 580 }
      ],
      otherServices: [{ name: "Full Wash & Oiling", cost: 500 }],
      laborCharge: 1200,
      createdBy: currentUser?.uid || "",
      createdAt: serverTimestamp(),
      updatedAt: serverTimestamp()
    });

    const logRef = doc(db, "maintenanceLogs", "demo_log_swift");
    batch.set(logRef, {
      logId: logRef.id,
      vehicleId: veh2Ref.id,
      ownerId: null,
      regNumber: "MH-06-CD-5678",
      jobCardId: job2Ref.id,
      serviceSummary: "Replaced 5W-30 synthetic oil, oil filter, cabin AC filter, and aligned wheels.",
      serviceDate: today,
      mileageAtService: 22400,
      nextDueMileage: veh2Schedule.nextServiceDueMileage,
      nextDueDate: veh2Schedule.nextServiceDueDate
    });

    await batch.commit();
    showToast("Demo data seeded! Check Job Cards, Vehicles, and Staff tabs.", "success");
  } catch (err) {
    showToast("Demo seeding failed: " + err.message, "danger");
  } finally {
    btn.disabled = false;
    btn.innerHTML = '<i class="bi bi-database-add me-1"></i> <span class="d-none d-md-inline">Seed Demo Data</span>';
  }
}

function bindEventHandlers() {
  // Open New Walk-In Job Card modal
  document.getElementById("open-new-jobcard-btn")?.addEventListener("click", openNewJobCardModal);

  // Add/update estimated parts & labor inside New Walk-In Job Card modal
  const addJobEstPartBtn = document.getElementById("add-job-est-part-btn");
  const jobEstPartsContainer = document.getElementById("job-est-parts-container");
  const jobEstLaborInput = document.getElementById("job-est-labor");

  if (addJobEstPartBtn) {
    addJobEstPartBtn.addEventListener("click", () => {
      pendingEstimateParts.push({ name: "", cost: 0 });
      renderJobEstimatePartRows();
    });
  }

  if (jobEstLaborInput) {
    jobEstLaborInput.addEventListener("input", updateJobEstimateTotalPreview);
  }

  if (jobEstPartsContainer) {
    jobEstPartsContainer.addEventListener("input", (e) => {
      const row = e.target.closest(".job-est-part-row");
      if (!row) return;
      const idx = Number(row.dataset.index);
      if (!pendingEstimateParts[idx]) return;

      if (e.target.classList.contains("job-est-part-name")) {
        pendingEstimateParts[idx].name = e.target.value;
      } else if (e.target.classList.contains("job-est-part-cost")) {
        pendingEstimateParts[idx].cost = Number(e.target.value) || 0;
        updateJobEstimateTotalPreview();
      }
    });

    jobEstPartsContainer.addEventListener("click", (e) => {
      const removeBtn = e.target.closest(".remove-job-est-part-btn");
      if (!removeBtn) return;
      const row = removeBtn.closest(".job-est-part-row");
      if (!row) return;
      const idx = Number(row.dataset.index);
      pendingEstimateParts.splice(idx, 1);
      renderJobEstimatePartRows();
    });
  }

  // Add/update other repair & service charges (greasing, oiling, washing, etc.)
  const addJobOtherServiceBtn = document.getElementById("add-job-other-service-btn");
  const jobOtherServicesContainer = document.getElementById("job-other-services-container");

  if (addJobOtherServiceBtn) {
    addJobOtherServiceBtn.addEventListener("click", () => {
      pendingOtherServices.push({ name: "", cost: 0 });
      renderJobOtherServiceRows();
    });
  }

  if (jobOtherServicesContainer) {
    jobOtherServicesContainer.addEventListener("input", (e) => {
      const row = e.target.closest(".job-other-service-row");
      if (!row) return;
      const idx = Number(row.dataset.index);
      if (!pendingOtherServices[idx]) return;

      if (e.target.classList.contains("job-other-service-name")) {
        pendingOtherServices[idx].name = e.target.value;
      } else if (e.target.classList.contains("job-other-service-cost")) {
        pendingOtherServices[idx].cost = Number(e.target.value) || 0;
        updateJobEstimateTotalPreview();
      }
    });

    jobOtherServicesContainer.addEventListener("click", (e) => {
      const removeBtn = e.target.closest(".remove-job-other-service-btn");
      if (!removeBtn) return;
      const row = removeBtn.closest(".job-other-service-row");
      if (!row) return;
      const idx = Number(row.dataset.index);
      pendingOtherServices.splice(idx, 1);
      renderJobOtherServiceRows();
    });
  }

  // Create New Walk-In Job Card + Vehicle registration/update via writeBatch
  document.getElementById("new-jobcard-form")?.addEventListener("submit", async (e) => {
    e.preventDefault();
    const submitBtn =
      document.getElementById("confirm-create-jobcard-btn") ||
      document.getElementById("submit-new-jobcard-btn");
    if (submitBtn) submitBtn.disabled = true;

    try {
      const getVal = (ids) => {
        for (const id of ids) {
          const el = document.getElementById(id);
          if (el && typeof el.value === "string") return el.value.trim();
        }
        return "";
      };

      const customerName = getVal(["job-customer-name", "job-owner-name"]);
      const customerPhone = getVal(["job-customer-phone", "job-owner-phone"]);
      const regNumber = getVal(["job-reg-number", "job-vehicle-reg"]).toUpperCase();
      const makeModel = getVal(["job-make-model", "job-vehicle-model"]);
      const vehicleType = getVal(["job-vehicle-type"]) || "Car / Sedan";
      const complaint = getVal(["job-notes", "job-complaint"]);
      const laborCharge = Number(getVal(["job-est-labor", "job-labor"])) || 0;
      const selectedMechId = getVal(["job-mechanic-select"]);

      if (!customerName || !regNumber || !makeModel || !complaint) {
        throw new Error(
          "Please fill in Customer Name, Registration Number, Make & Model, and Work Notes."
        );
      }

      const selectedMech = allUsers.find((u) => u.uid === selectedMechId);

      const partsUsed = pendingEstimateParts
        .map((p) => ({ name: (p.name || "").trim(), cost: Number(p.cost) || 0 }))
        .filter((p) => p.name.length > 0);

      const otherServices = pendingOtherServices
        .map((s) => ({ name: (s.name || "").trim(), cost: Number(s.cost) || 0 }))
        .filter((s) => s.name.length > 0);

      const existingVehicle = allVehicles.find(
        (v) => (v.regNumber || "").toUpperCase() === regNumber
      );

      const batch = writeBatch(db);
      const jobRef = doc(collection(db, "jobCards"));
      const vehicleRef = existingVehicle
        ? doc(db, "vehicles", existingVehicle.vehicleId || existingVehicle.id)
        : doc(collection(db, "vehicles"));

      if (!existingVehicle) {
        const schedule = calculateNextService(todayISO(), 0);
        batch.set(vehicleRef, {
          vehicleId: vehicleRef.id,
          ownerId: null,
          customerName,
          customerPhone,
          ownerName: customerName,
          regNumber,
          makeModel,
          vehicleType,
          currentMileage: 0,
          lastServiceDate: "",
          lastServiceMileage: 0,
          ...schedule
        });
      } else {
        batch.update(vehicleRef, {
          customerName,
          customerPhone,
          ownerName: customerName,
          makeModel,
          vehicleType
        });
      }

      batch.set(jobRef, {
        jobCardId: jobRef.id,
        vehicleId: vehicleRef.id,
        ownerId: existingVehicle?.ownerId ?? null,
        regNumber,
        makeModel,
        customerName,
        customerPhone,
        ownerName: customerName,
        mechanicId: selectedMechId || "",
        mechanicName: selectedMech ? selectedMech.name : "Unassigned",
        complaint,
        tasks: [],
        currentMileage: Number(existingVehicle?.currentMileage) || 0,
        status: selectedMechId ? "In Service" : "Pending",
        mechanicNotes: "",
        partsUsed,
        otherServices,
        laborCharge,
        createdBy: currentUser?.uid || "",
        createdAt: serverTimestamp(),
        updatedAt: serverTimestamp()
      });

      await batch.commit();
      newJobCardModal.hide();
      showToast(`Job card created for ${regNumber}.`, "success");
    } catch (err) {
      showToast("Failed to create job card: " + err.message, "danger");
    } finally {
      if (submitBtn) submitBtn.disabled = false;
    }
  });

  // Save changes from Edit Job Card modal
  document.getElementById("edit-jobcard-form")?.addEventListener("submit", async (e) => {
    e.preventDefault();
    const btn = document.getElementById("save-edit-job-btn");
    const jobCardId = document.getElementById("edit-jobcard-id").value;
    const selectedMechId = document.getElementById("edit-job-mechanic-select").value;
    const selectedMech = allUsers.find((u) => u.uid === selectedMechId);
    const customerName = document.getElementById("edit-job-customer-name").value.trim();

    if (btn) btn.disabled = true;
    try {
      await updateDoc(doc(db, "jobCards", jobCardId), {
        customerName,
        ownerName: customerName,
        customerPhone: document.getElementById("edit-job-customer-phone").value.trim(),
        regNumber: document.getElementById("edit-job-reg-number").value.trim().toUpperCase(),
        makeModel: document.getElementById("edit-job-make-model").value.trim(),
        mechanicId: selectedMechId || "",
        mechanicName: selectedMech ? selectedMech.name : "Unassigned",
        laborCharge: Number(document.getElementById("edit-job-labor").value) || 0,
        complaint: document.getElementById("edit-job-complaint").value.trim(),
        updatedAt: serverTimestamp()
      });

      editJobCardModal.hide();
      showToast("Job card updated.", "success");
    } catch (err) {
      showToast("Failed to update job card: " + err.message, "danger");
    } finally {
      if (btn) btn.disabled = false;
    }
  });

  // Assign Mechanic form submit
  document.getElementById("assign-mechanic-form")?.addEventListener("submit", async (e) => {
    e.preventDefault();
    const jobCardId = document.getElementById("assign-jobcard-id").value;
    const mechanicId = document.getElementById("assign-mechanic-select").value;
    if (!mechanicId) {
      showToast("Please select a mechanic.", "warning");
      return;
    }

    const mech = allUsers.find((u) => u.uid === mechanicId);
    try {
      await updateDoc(doc(db, "jobCards", jobCardId), {
        mechanicId,
        mechanicName: mech ? mech.name : "Assigned Mechanic",
        updatedAt: serverTimestamp()
      });
      assignModal.hide();
      showToast("Mechanic assigned successfully.", "success");
    } catch (err) {
      showToast("Failed to assign mechanic: " + err.message, "danger");
    }
  });

  // Job card status filter buttons
  document.querySelectorAll("#admin-job-filters button[data-filter]").forEach((btn) => {
    btn.addEventListener("click", () => {
      document.querySelectorAll("#admin-job-filters button[data-filter]").forEach((b) => {
        b.classList.remove("btn-dark", "active");
        b.classList.add("btn-outline-secondary");
      });
      btn.classList.remove("btn-outline-secondary");
      btn.classList.add("btn-dark", "active");
      activeJobFilter = btn.dataset.filter;
      renderJobCardsTable();
    });
  });

  // Generate Invoice modal controls
  document.getElementById("add-bill-part-btn")?.addEventListener("click", () => {
    pendingBillItems.push({ description: "", amount: 0 });
    renderBillPartRows();
  });

  document.getElementById("bill-labor-input")?.addEventListener("input", updateBillGrandTotalPreview);

  document.getElementById("generate-bill-form")?.addEventListener("submit", async (e) => {
    e.preventDefault();
    const jobCardId = document.getElementById("bill-jobcard-id").value;
    const job = allJobCards.find((j) => (j.jobCardId || j.id) === jobCardId);
    if (!job) return;

    const laborCharge = Number(document.getElementById("bill-labor-input").value) || 0;
    const paymentStatus = document.getElementById("bill-payment-status").value || "Pending";
    const items = pendingBillItems
      .map((i) => ({ description: (i.description || "").trim(), amount: Number(i.amount) || 0 }))
      .filter((i) => i.description.length > 0);

    const partsSubtotal = items.reduce((sum, i) => sum + i.amount, 0);
    const totalAmount = partsSubtotal + laborCharge;

    try {
      const billRef = doc(collection(db, "bills"));
      const customerName = getCustomerLabel(job);

      await setDoc(billRef, {
        billId: billRef.id,
        jobCardId,
        vehicleId: job.vehicleId || null,
        ownerId: job.ownerId ?? null,
        regNumber: job.regNumber || "",
        makeModel: job.makeModel || "",
        customerName,
        customerPhone: job.customerPhone || "",
        ownerName: customerName,
        items,
        laborCharge,
        totalAmount,
        paymentStatus,
        createdBy: currentUser?.uid || "",
        createdAt: serverTimestamp()
      });

      generateBillModal.hide();
      showToast(`Invoice generated (${formatINR(totalAmount)}).`, "success");
    } catch (err) {
      showToast("Failed to generate invoice: " + err.message, "danger");
    }
  });

  // Receipt modal actions
  document.getElementById("print-receipt-btn")?.addEventListener("click", () => {
    if (activeReceiptContext) {
      printCurrentReceipt(activeReceiptContext.bill, activeReceiptContext.jobCard);
    }
  });

  document.getElementById("download-receipt-btn")?.addEventListener("click", () => {
    if (activeReceiptContext) {
      downloadReceiptFile(activeReceiptContext.bill, activeReceiptContext.jobCard);
    }
  });

  // Optional demo data seeding button
  document.getElementById("seed-demo-btn")?.addEventListener("click", seedDemoData);
}

initAdminDashboard();