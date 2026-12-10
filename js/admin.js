/**
 * js/admin.js
 * ---------------------------------------------------------------------------
 * Station Admin / Service Manager Dashboard Logic:
 * - Protected by RBAC (only role === "admin" may access)
 * - Real-time `onSnapshot` listeners for jobCards, bills, vehicles, and users
 * - Incoming request approval & Mechanic assignment (users where role == "mechanic")
 * - Itemized INR invoice generation from Completed job cards (`bills`)
 * - Payment status toggle (`Pending` <-> `Paid`)
 * - Final delivery approval (`Completed` -> `Delivered` after billing)
 * - Optional Demo Data Seeding helper for viva / demonstration
 */

import {
  collection,
  doc,
  onSnapshot,
  setDoc,
  updateDoc,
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
let pendingBillItems = [];

// Bootstrap modal instances
let assignModal = null;
let generateBillModal = null;
let receiptModal = null;

async function initAdminDashboard() {
  try {
    const session = await protectDashboardPage("admin");
    currentUser = session.user;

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
      renderJobCardsTable(); // Re-render so "Generate Invoice" vs "Mark Delivered" stays accurate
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

  // 4. Users (Owners, Mechanics, Admins)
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
      const parts = Array.isArray(job.partsUsed) ? job.partsUsed : [];
      const partsCost = parts.reduce((sum, p) => sum + (Number(p.cost) || 0), 0);
      const totalEst = partsCost + (Number(job.laborCharge) || 0);
      const existingBill = allBills.find((b) => b.jobCardId === job.jobCardId);

      // Build valid Admin action buttons based on job status & billing state
      let actionsHtml = "";
      if (job.status === "Pending") {
        actionsHtml = `
          <button class="btn btn-primary btn-sm assign-mech-btn" data-id="${escapeHtml(job.jobCardId)}">
            <i class="bi bi-person-check me-1"></i> ${job.mechanicId ? "Reassign" : "Assign Mechanic"}
          </button>`;
      } else if (job.status === "In Service") {
        actionsHtml = `<span class="text-slate-500 small">In Progress by Mechanic</span>`;
      } else if (job.status === "Completed") {
        if (!existingBill) {
          actionsHtml = `
            <button class="btn btn-success btn-sm generate-bill-btn" data-id="${escapeHtml(
              job.jobCardId
            )}">
              <i class="bi bi-receipt me-1"></i> Generate Invoice
            </button>`;
        } else {
          actionsHtml = `
            <div class="d-flex justify-content-end gap-1 flex-wrap">
              <button class="btn btn-outline-secondary btn-sm preview-bill-btn" data-bill-id="${escapeHtml(
                existingBill.billId
              )}">
                Invoice
              </button>
              <button class="btn btn-dark btn-sm mark-delivered-btn" data-id="${escapeHtml(
                job.jobCardId
              )}">
                <i class="bi bi-check2-all me-1"></i> Mark Delivered
              </button>
            </div>`;
        }
      } else if (job.status === "Delivered") {
        actionsHtml = existingBill
          ? `<button class="btn btn-outline-secondary btn-sm preview-bill-btn" data-bill-id="${escapeHtml(
              existingBill.billId
            )}"><i class="bi bi-receipt me-1"></i> View Invoice</button>`
          : `<span class="text-slate-500 small">Delivered</span>`;
      }

      return `
        <tr>
          <td>
            <div class="fw-bold">${escapeHtml(job.makeModel)}</div>
            <div class="small">
              <span class="badge bg-light text-dark border mono-code">${escapeHtml(job.regNumber)}</span>
              <span class="text-slate-600 ms-1">${escapeHtml(job.ownerName)}</span>
            </div>
          </td>
          <td style="max-width: 260px;">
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
            <div>${parts.length} part(s) &bull; Labor ${formatINR(job.laborCharge)}</div>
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
  tbody.querySelectorAll(".generate-bill-btn").forEach((btn) => {
    btn.addEventListener("click", () => openGenerateBillModal(btn.dataset.id));
  });
  tbody.querySelectorAll(".mark-delivered-btn").forEach((btn) => {
    btn.addEventListener("click", () => markJobDelivered(btn.dataset.id, btn));
  });
  tbody.querySelectorAll(".preview-bill-btn").forEach((btn) => {
    btn.addEventListener("click", () => openReceiptPreview(btn.dataset.billId));
  });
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
          <td>${escapeHtml(bill.ownerName)}</td>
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
          <td>${escapeHtml(v.ownerName)}</td>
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
 * Renders the Users & Staff directory from Firestore `users`.
 */
function renderUsersTable() {
  const tbody = document.getElementById("admin-users-tbody");
  if (allUsers.length === 0) {
    tbody.innerHTML = `<tr><td colspan="5" class="text-center text-slate-500 py-4">No user records found.</td></tr>`;
    return;
  }

  const roleBadgeMap = {
    owner: "bg-primary-subtle text-primary-emphasis border border-primary-subtle",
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
  const job = allJobCards.find((j) => j.jobCardId === jobCardId);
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

  document.getElementById("assign-jobcard-id").value = job.jobCardId;
  document.getElementById("assign-job-summary").innerHTML = `
    <div><strong>Vehicle:</strong> ${escapeHtml(job.regNumber)} — ${escapeHtml(job.makeModel)}</div>
    <div><strong>Owner:</strong> ${escapeHtml(job.ownerName)}</div>
    <div><strong>Issue:</strong> ${escapeHtml(job.complaint)}</div>
  `;

  assignModal.show();
}

/**
 * Opens Generate Itemized Invoice modal from a Completed job card.
 */
function openGenerateBillModal(jobCardId) {
  const job = allJobCards.find((j) => j.jobCardId === jobCardId);
  if (!job || job.status !== "Completed") {
    showToast("Invoices can only be generated for Completed job cards.", "warning");
    return;
  }

  const alreadyBilled = allBills.some((b) => b.jobCardId === job.jobCardId);
  if (alreadyBilled) {
    showToast("An invoice has already been generated for this job card.", "info");
    return;
  }

  document.getElementById("bill-jobcard-id").value = job.jobCardId;
  document.getElementById("bill-job-meta").innerHTML = `
    <div class="d-flex flex-wrap justify-content-between gap-2">
      <div><strong>Vehicle:</strong> ${escapeHtml(job.regNumber)} (${escapeHtml(job.makeModel)})</div>
      <div><strong>Owner:</strong> ${escapeHtml(job.ownerName)}</div>
      <div><strong>Mechanic:</strong> ${escapeHtml(job.mechanicName)}</div>
    </div>
    ${
      job.mechanicNotes
        ? `<div class="mt-2 pt-2 border-top"><strong>Service Summary:</strong> ${escapeHtml(
            job.mechanicNotes
          )}</div>`
        : ""
    }
  `;

  const parts = Array.isArray(job.partsUsed) ? job.partsUsed : [];
  pendingBillItems = parts.map((p) => ({
    description: p.name || "Spare Part",
    amount: Number(p.cost) || 0
  }));

  const previewBody = document.getElementById("bill-items-preview");
  previewBody.innerHTML =
    pendingBillItems.length > 0
      ? pendingBillItems
          .map(
            (item) => `
          <tr>
            <td>${escapeHtml(item.description)}</td>
            <td class="text-end">${formatINR(item.amount)}</td>
          </tr>`
          )
          .join("")
      : `<tr><td colspan="2" class="text-center text-muted small">No replaced parts logged</td></tr>`;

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
  const job = allJobCards.find((j) => j.jobCardId === jobCardId);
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
  const linkedJob = allJobCards.find((j) => j.jobCardId === bill.jobCardId) || null;
  activeReceiptContext = { bill, jobCard: linkedJob };
  document.getElementById("receipt-modal-body").innerHTML = buildReceiptHtml(bill, linkedJob);
  receiptModal.show();
}

/**
 * Optional Demo Data Seeding Helper for viva/presentation:
 * Seeds sample vehicles, jobCards across all statuses, a maintenanceLog, and a bill
 * using a Firestore writeBatch. Uses real registered Owner/Mechanic UIDs if present.
 */
async function seedDemoData() {
  const btn = document.getElementById("seed-demo-btn");
  btn.disabled = true;
  btn.innerHTML = '<span class="spinner-border spinner-border-sm me-1"></span>Seeding...';

  try {
    const batch = writeBatch(db);
    const today = todayISO();

    // Reuse existing real owner/mechanic users if registered; otherwise create demo user profiles
    const realOwner = allUsers.find((u) => u.role === "owner");
    const realMechanic = allUsers.find((u) => u.role === "mechanic");

    const demoOwnerId = realOwner ? realOwner.uid : "demo_owner_01";
    const demoOwnerName = realOwner ? realOwner.name : "Rohan Deshmukh (Demo)";

    const demoMechId = realMechanic ? realMechanic.uid : "demo_mechanic_01";
    const demoMechName = realMechanic ? realMechanic.name : "Vikram Patil (Demo)";

    if (!realOwner) {
      batch.set(doc(db, "users", demoOwnerId), {
        uid: demoOwnerId,
        name: demoOwnerName,
        email: "rohan.demo@autocare.local",
        phone: "9820011223",
        role: "owner",
        createdAt: serverTimestamp()
      });
    }

    if (!realMechanic) {
      batch.set(doc(db, "users", demoMechId), {
        uid: demoMechId,
        name: demoMechName,
        email: "vikram.demo@autocare.local",
        phone: "9820044556",
        role: "mechanic",
        createdAt: serverTimestamp()
      });
    }

    // Create 2 sample vehicles (one Due Soon / Overdue, one Up to Date)
    const veh1Ref = doc(db, "vehicles", "demo_veh_creta");
    const veh1Schedule = calculateNextService("2026-06-01", 30000);
    batch.set(veh1Ref, {
      vehicleId: veh1Ref.id,
      ownerId: demoOwnerId,
      ownerName: demoOwnerName,
      regNumber: "MH-12-AB-1234",
      makeModel: "Hyundai Creta SX (2023)",
      vehicleType: "SUV / MUV",
      currentMileage: 34750, // Within 500 km of 35,000 -> Due Soon!
      lastServiceDate: "2026-06-01",
      lastServiceMileage: 30000,
      ...veh1Schedule
    });

    const veh2Ref = doc(db, "vehicles", "demo_veh_swift");
    const veh2Schedule = calculateNextService(today, 22400);
    batch.set(veh2Ref, {
      vehicleId: veh2Ref.id,
      ownerId: demoOwnerId,
      ownerName: demoOwnerName,
      regNumber: "KA-01-MG-5678",
      makeModel: "Maruti Suzuki Swift ZXi",
      vehicleType: "Car / Sedan",
      currentMileage: 22400,
      lastServiceDate: today,
      lastServiceMileage: 22400,
      ...veh2Schedule
    });

    // Job Card 1: Pending (unassigned)
    const job1Ref = doc(db, "jobCards", "demo_job_pending");
    batch.set(job1Ref, {
      jobCardId: job1Ref.id,
      vehicleId: veh1Ref.id,
      regNumber: "MH-12-AB-1234",
      makeModel: "Hyundai Creta SX (2023)",
      ownerId: demoOwnerId,
      ownerName: demoOwnerName,
      mechanicId: "",
      mechanicName: "Unassigned",
      complaint: "35,000 km periodic service + front brake pad squeaking check",
      currentMileage: 34750,
      status: "Pending",
      mechanicNotes: "",
      partsUsed: [],
      laborCharge: 0,
      createdAt: serverTimestamp(),
      updatedAt: serverTimestamp()
    });

    // Job Card 2: Completed (ready for Admin invoice generation)
    const job2Ref = doc(db, "jobCards", "demo_job_completed");
    batch.set(job2Ref, {
      jobCardId: job2Ref.id,
      vehicleId: veh2Ref.id,
      regNumber: "KA-01-MG-5678",
      makeModel: "Maruti Suzuki Swift ZXi",
      ownerId: demoOwnerId,
      ownerName: demoOwnerName,
      mechanicId: demoMechId,
      mechanicName: demoMechName,
      complaint: "Annual engine oil change, AC filter cleaning, and wheel alignment",
      currentMileage: 22400,
      status: "Completed",
      mechanicNotes: "Replaced 5W-30 synthetic oil, oil filter, cabin AC filter, and balanced all 4 wheels.",
      partsUsed: [
        { name: "5W-30 Fully Synthetic Engine Oil (4L)", cost: 2450 },
        { name: "OEM Oil Filter", cost: 420 },
        { name: "Cabin AC Air Filter", cost: 580 }
      ],
      laborCharge: 1200,
      createdAt: serverTimestamp(),
      updatedAt: serverTimestamp()
    });

    // Maintenance Log for Completed Job 2
    const logRef = doc(db, "maintenanceLogs", "demo_log_swift");
    batch.set(logRef, {
      logId: logRef.id,
      vehicleId: veh2Ref.id,
      regNumber: "KA-01-MG-5678",
      ownerId: demoOwnerId,
      jobCardId: job2Ref.id,
      serviceSummary: "Replaced 5W-30 synthetic oil, oil filter, cabin AC filter, and balanced all 4 wheels.",
      serviceDate: today,
      mileageAtService: 22400,
      nextDueMileage: veh2Schedule.nextServiceDueMileage,
      nextDueDate: veh2Schedule.nextServiceDueDate
    });

    await batch.commit();
    showToast("Demo data seeded! Check Job Cards, Vehicles, and Users tabs.", "success");
  } catch (err) {
    showToast("Demo seeding failed: " + err.message, "danger");
  } finally {
    btn.disabled = false;
    btn.innerHTML = '<i class="bi bi-database-add me-1"></i> <span class="d-none d-md-inline">Seed Demo Data</span>';
  }
}

function bindEventHandlers() {
  // Job status filter pills
  const filterGroup = document.getElementById("admin-job-filters");
  filterGroup.querySelectorAll("button").forEach((btn) => {
    btn.addEventListener("click", () => {
      filterGroup.querySelectorAll("button").forEach((b) => {
        b.classList.remove("btn-dark", "active");
        b.classList.add("btn-outline-secondary");
      });
      btn.classList.remove("btn-outline-secondary");
      btn.classList.add("btn-dark", "active");
      activeJobFilter = btn.dataset.filter;
      renderJobCardsTable();
    });
  });

  // Assign Mechanic form submit
  document.getElementById("assign-mechanic-form").addEventListener("submit", async (e) => {
    e.preventDefault();
    const btn = document.getElementById("confirm-assign-btn");
    btn.disabled = true;

    try {
      const jobCardId = document.getElementById("assign-jobcard-id").value;
      const mechanicUid = document.getElementById("assign-mechanic-select").value;
      const mechanic = getAvailableMechanics().find((m) => m.uid === mechanicUid);
      if (!mechanic) throw new Error("Please select a valid mechanic.");

      await updateDoc(doc(db, "jobCards", jobCardId), {
        mechanicId: mechanic.uid,
        mechanicName: mechanic.name,
        updatedAt: serverTimestamp()
      });

      assignModal.hide();
      showToast(`Assigned ${mechanic.name} to job card.`, "success");
    } catch (err) {
      showToast("Assignment failed: " + err.message, "danger");
    } finally {
      btn.disabled = false;
    }
  });

  // Live grand total update when Admin edits labor charge in Invoice modal
  document.getElementById("bill-labor-input").addEventListener("input", updateBillGrandTotalPreview);

  // Generate & Save Invoice (`bills` collection)
  document.getElementById("generate-bill-form").addEventListener("submit", async (e) => {
    e.preventDefault();
    const btn = document.getElementById("confirm-generate-bill-btn");
    btn.disabled = true;

    try {
      const jobCardId = document.getElementById("bill-jobcard-id").value;
      const laborCharge = Number(document.getElementById("bill-labor-input").value) || 0;
      const paymentStatus = document.getElementById("bill-payment-status").value;
      const job = allJobCards.find((j) => j.jobCardId === jobCardId);

      if (!job) throw new Error("Job card not found.");

      const partsSubtotal = pendingBillItems.reduce((sum, i) => sum + (Number(i.amount) || 0), 0);
      const totalAmount = partsSubtotal + laborCharge;

      const newBillRef = doc(collection(db, "bills"));
      await setDoc(newBillRef, {
        billId: newBillRef.id,
        jobCardId: job.jobCardId,
        vehicleId: job.vehicleId,
        regNumber: job.regNumber,
        ownerId: job.ownerId,
        ownerName: job.ownerName,
        items: pendingBillItems,
        laborCharge,
        totalAmount,
        paymentStatus,
        createdAt: serverTimestamp()
      });

      generateBillModal.hide();
      showToast("Itemized INR invoice generated! You can now mark the job Delivered.", "success");
    } catch (err) {
      showToast("Failed to generate invoice: " + err.message, "danger");
    } finally {
      btn.disabled = false;
    }
  });

  // Seed Demo Data button
  document.getElementById("seed-demo-btn").addEventListener("click", seedDemoData);

  // Receipt Print & Download Actions
  document.getElementById("print-receipt-btn").addEventListener("click", () => {
    printCurrentReceipt();
  });

  document.getElementById("download-receipt-btn").addEventListener("click", () => {
    if (!activeReceiptContext) return;
    downloadReceiptFile(activeReceiptContext.bill, activeReceiptContext.jobCard);
  });
}

initAdminDashboard();
