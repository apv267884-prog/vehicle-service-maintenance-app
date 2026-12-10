/**
 * js/owner.js
 * ---------------------------------------------------------------------------
 * Vehicle Owner Dashboard Logic:
 * - Protected by RBAC (only role === "owner" may access)
 * - Real-time Firestore `onSnapshot` listeners for vehicles, jobCards,
 *   maintenanceLogs, and bills
 * - Vehicle registration/editing with automatic +5,000 km / +6 months calculation
 * - Automated mileage & date maintenance reminder evaluation
 * - Service request booking & live sequential status tracker
 * - Itemized INR invoice viewer, print, and download
 */

import {
  collection,
  doc,
  query,
  where,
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
  getJobStepperHtml,
  getPaymentBadge,
  showToast,
  buildReceiptHtml,
  printCurrentReceipt,
  downloadReceiptFile
} from "./utils.js";

// Local reactive state synced by Firestore onSnapshot listeners
let currentUser = null;
let currentProfile = null;
let vehiclesList = [];
let jobCardsList = [];
let logsList = [];
let billsList = [];
let activeReceiptContext = null;

// Bootstrap modal instances (initialized on DOM ready)
let vehicleModal = null;
let bookServiceModal = null;
let receiptModal = null;

/**
 * Bootstraps the Owner Dashboard after RBAC authentication succeeds.
 */
async function initOwnerDashboard() {
  try {
    const session = await protectDashboardPage("owner");
    currentUser = session.user;
    currentProfile = session.userProfile;

    vehicleModal = new window.bootstrap.Modal(document.getElementById("vehicleModal"));
    bookServiceModal = new window.bootstrap.Modal(document.getElementById("bookServiceModal"));
    receiptModal = new window.bootstrap.Modal(document.getElementById("receiptModal"));

    bindEventHandlers();
    startRealtimeListeners();
  } catch (err) {
    console.error("Failed to initialize Owner Dashboard:", err);
  }
}

/**
 * Attaches Cloud Firestore `onSnapshot` real-time listeners scoped to the
 * logged-in owner's UID. Sorting is performed client-side so no manual
 * composite indexes are required on a fresh Firebase Spark project.
 */
function startRealtimeListeners() {
  const uid = currentUser.uid;

  // 1. Listen to Owner's Vehicles
  const vehiclesQuery = query(collection(db, "vehicles"), where("ownerId", "==", uid));
  onSnapshot(
    vehiclesQuery,
    (snapshot) => {
      vehiclesList = snapshot.docs.map((d) => ({ id: d.id, ...d.data() }));
      vehiclesList.sort((a, b) => (a.regNumber || "").localeCompare(b.regNumber || ""));
      renderVehiclesAndReminders();
      populateBookingVehicleSelect();
      updateOwnerKpis();
    },
    (error) => showToast("Error syncing vehicles: " + error.message, "danger")
  );

  // 2. Listen to Owner's Job Cards (live status updates from Mechanic & Admin)
  const jobsQuery = query(collection(db, "jobCards"), where("ownerId", "==", uid));
  onSnapshot(
    jobsQuery,
    (snapshot) => {
      jobCardsList = snapshot.docs.map((d) => ({ id: d.id, ...d.data() }));
      jobCardsList.sort((a, b) => (b.createdAt?.toMillis?.() || 0) - (a.createdAt?.toMillis?.() || 0));
      renderJobCards();
      updateOwnerKpis();
    },
    (error) => showToast("Error syncing job cards: " + error.message, "danger")
  );

  // 3. Listen to Maintenance Logs
  const logsQuery = query(collection(db, "maintenanceLogs"), where("ownerId", "==", uid));
  onSnapshot(
    logsQuery,
    (snapshot) => {
      logsList = snapshot.docs.map((d) => ({ id: d.id, ...d.data() }));
      logsList.sort((a, b) => (b.serviceDate || "").localeCompare(a.serviceDate || ""));
      renderMaintenanceLogs();
    },
    (error) => showToast("Error syncing maintenance logs: " + error.message, "danger")
  );

  // 4. Listen to Itemized Bills / Invoices
  const billsQuery = query(collection(db, "bills"), where("ownerId", "==", uid));
  onSnapshot(
    billsQuery,
    (snapshot) => {
      billsList = snapshot.docs.map((d) => ({ id: d.id, ...d.data() }));
      billsList.sort((a, b) => (b.createdAt?.toMillis?.() || 0) - (a.createdAt?.toMillis?.() || 0));
      renderBills();
      updateOwnerKpis();
    },
    (error) => showToast("Error syncing invoices: " + error.message, "danger")
  );
}

/**
 * Updates the 4 top KPI summary counters.
 */
function updateOwnerKpis() {
  document.getElementById("kpi-vehicles").textContent = vehiclesList.length;

  const activeJobs = jobCardsList.filter(
    (j) => j.status === "Pending" || j.status === "In Service"
  ).length;
  document.getElementById("kpi-active-jobs").textContent = activeJobs;

  const alertsCount = vehiclesList.filter((v) => {
    const rem = getMaintenanceReminder(v);
    return rem.status === "Due Soon" || rem.status === "Overdue";
  }).length;
  document.getElementById("kpi-alerts").textContent = alertsCount;

  const unpaidCount = billsList.filter((b) => b.paymentStatus !== "Paid").length;
  document.getElementById("kpi-unpaid-bills").textContent = unpaidCount;
}

/**
 * Renders vehicle cards and the automated maintenance reminder banner.
 */
function renderVehiclesAndReminders() {
  const grid = document.getElementById("vehicles-grid");
  const banner = document.getElementById("owner-reminders-banner");

  if (vehiclesList.length === 0) {
    banner.classList.add("d-none");
    grid.innerHTML = `
      <div class="col-12">
        <div class="surface-card empty-state">
          <i class="bi bi-car-front"></i>
          <h6 class="fw-bold text-dark">No Vehicles Registered Yet</h6>
          <p class="small mb-3">Register your car or bike to track service schedules and book appointments.</p>
          <button class="btn btn-primary btn-sm" id="empty-register-veh-btn">
            <i class="bi bi-plus-circle me-1"></i> Register Your First Vehicle
          </button>
        </div>
      </div>`;
    document
      .getElementById("empty-register-veh-btn")
      ?.addEventListener("click", () => openVehicleModal());
    return;
  }

  // Evaluate reminders across all vehicles
  const flaggedVehicles = vehiclesList
    .map((v) => ({ vehicle: v, reminder: getMaintenanceReminder(v) }))
    .filter((item) => item.reminder.status !== "Up to Date");

  if (flaggedVehicles.length > 0) {
    const hasOverdue = flaggedVehicles.some((f) => f.reminder.status === "Overdue");
    banner.className = `alert ${
      hasOverdue ? "alert-danger" : "alert-warning"
    } border shadow-sm mb-4`;
    banner.innerHTML = `
      <div class="d-flex flex-wrap justify-content-between align-items-center gap-2">
        <div>
          <div class="fw-bold"><i class="bi bi-bell-fill me-1"></i> Automated Maintenance Reminders (${flaggedVehicles.length})</div>
          <div class="small mt-1">
            ${flaggedVehicles
              .map(
                ({ vehicle, reminder }) =>
                  `<span class="me-3"><strong>${escapeHtml(vehicle.regNumber)}</strong> (${escapeHtml(
                    reminder.status
                  )}: ${escapeHtml(reminder.reason)})</span>`
              )
              .join("")}
          </div>
        </div>
        <button class="btn btn-dark btn-sm fw-semibold" id="banner-book-btn">Book Service Now</button>
      </div>`;
    banner.classList.remove("d-none");
    document
      .getElementById("banner-book-btn")
      ?.addEventListener("click", () => openBookingModal(flaggedVehicles[0].vehicle.vehicleId));
  } else {
    banner.classList.add("d-none");
  }

  grid.innerHTML = vehiclesList
    .map((v) => {
      const rem = getMaintenanceReminder(v);
      return `
        <div class="col-md-6 col-xl-4">
          <div class="surface-card p-4 h-100 d-flex flex-column justify-content-between">
            <div>
              <div class="d-flex justify-content-between align-items-start gap-2 mb-2">
                <div>
                  <span class="badge bg-light text-dark border mono-code fw-bold px-2 py-1 mb-1">${escapeHtml(
                    v.regNumber
                  )}</span>
                  <h5 class="fw-bold mb-0">${escapeHtml(v.makeModel)}</h5>
                  <small class="text-slate-500">${escapeHtml(v.vehicleType)}</small>
                </div>
                <span class="badge badge-status ${rem.badgeClass}">
                  <i class="bi ${rem.icon} me-1"></i>${escapeHtml(rem.status)}
                </span>
              </div>

              <div class="row g-2 my-3 p-2 rounded-3 bg-light border small">
                <div class="col-6">
                  <div class="text-slate-500">Current Odometer</div>
                  <div class="fw-semibold">${formatMileage(v.currentMileage)}</div>
                </div>
                <div class="col-6">
                  <div class="text-slate-500">Last Service</div>
                  <div class="fw-semibold">${formatDisplayDate(v.lastServiceDate)}</div>
                </div>
                <div class="col-6">
                  <div class="text-slate-500">Next Due Mileage</div>
                  <div class="fw-semibold">${formatMileage(v.nextServiceDueMileage)}</div>
                </div>
                <div class="col-6">
                  <div class="text-slate-500">Next Due Date</div>
                  <div class="fw-semibold">${formatDisplayDate(v.nextServiceDueDate)}</div>
                </div>
              </div>

              <div class="small text-slate-600 mb-3">
                <i class="bi bi-info-circle me-1"></i>${escapeHtml(rem.reason)}
              </div>
            </div>

            <div class="d-flex gap-2 pt-2 border-top">
              <button class="btn btn-outline-secondary btn-sm flex-grow-1 edit-vehicle-btn" data-id="${escapeHtml(
                v.vehicleId
              )}">
                <i class="bi bi-pencil me-1"></i> Edit
              </button>
              <button class="btn btn-primary btn-sm flex-grow-1 quick-book-btn" data-id="${escapeHtml(
                v.vehicleId
              )}">
                <i class="bi bi-calendar2-plus me-1"></i> Book Service
              </button>
            </div>
          </div>
        </div>`;
    })
    .join("");

  grid.querySelectorAll(".edit-vehicle-btn").forEach((btn) => {
    btn.addEventListener("click", () => openVehicleModal(btn.dataset.id));
  });
  grid.querySelectorAll(".quick-book-btn").forEach((btn) => {
    btn.addEventListener("click", () => openBookingModal(btn.dataset.id));
  });
}

/**
 * Renders live job cards with real-time progress stepper and mechanic notes.
 */
function renderJobCards() {
  const container = document.getElementById("owner-jobcards-list");
  if (jobCardsList.length === 0) {
    container.innerHTML = `
      <div class="col-12">
        <div class="surface-card empty-state">
          <i class="bi bi-clipboard2"></i>
          <h6 class="fw-bold text-dark">No Service Requests Yet</h6>
          <p class="small mb-0">Click "Book Service" above to submit a new service job card.</p>
        </div>
      </div>`;
    return;
  }

  container.innerHTML = jobCardsList
    .map((job) => {
      const parts = Array.isArray(job.partsUsed) ? job.partsUsed : [];
      const partsCost = parts.reduce((sum, p) => sum + (Number(p.cost) || 0), 0);
      const totalEstimate = partsCost + (Number(job.laborCharge) || 0);

      return `
        <div class="col-lg-6">
          <div class="surface-card p-4 h-100">
            <div class="d-flex justify-content-between align-items-start gap-2 mb-2">
              <div>
                <div class="d-flex align-items-center gap-2">
                  <span class="fw-bold fs-5">${escapeHtml(job.makeModel)}</span>
                  <span class="badge bg-light text-dark border mono-code">${escapeHtml(job.regNumber)}</span>
                </div>
                <div class="text-slate-500 small">
                  Job ID: <span class="mono-code">${escapeHtml(job.jobCardId)}</span> &bull;
                  Odometer: ${formatMileage(job.currentMileage)}
                </div>
              </div>
              ${getJobStatusBadge(job.status)}
            </div>

            ${getJobStepperHtml(job.status)}

            <div class="mt-3 p-3 rounded-3 bg-light border small">
              <div class="mb-1"><strong>Reported Issue:</strong> ${escapeHtml(job.complaint)}</div>
              <div class="mb-1">
                <strong>Assigned Mechanic:</strong>
                ${
                  job.mechanicName && job.mechanicName !== "Unassigned"
                    ? `<span class="text-dark fw-semibold">${escapeHtml(job.mechanicName)}</span>`
                    : `<span class="text-slate-500">Awaiting Admin Assignment</span>`
                }
              </div>
              ${
                job.mechanicNotes
                  ? `<div class="mt-2 pt-2 border-top"><strong>Mechanic Notes:</strong> ${escapeHtml(
                      job.mechanicNotes
                    )}</div>`
                  : ""
              }
            </div>

            ${
              parts.length > 0 || Number(job.laborCharge) > 0
                ? `
              <div class="mt-3 small">
                <div class="fw-semibold text-slate-600 mb-1">Parts &amp; Labor Logged:</div>
                <ul class="list-unstyled mb-1 text-slate-600">
                  ${parts
                    .map(
                      (p) =>
                        `<li class="d-flex justify-content-between"><span>&bull; ${escapeHtml(
                          p.name
                        )}</span><span>${formatINR(p.cost)}</span></li>`
                    )
                    .join("")}
                  <li class="d-flex justify-content-between">
                    <span>&bull; Labor Charge</span>
                    <span>${formatINR(job.laborCharge)}</span>
                  </li>
                </ul>
                <div class="d-flex justify-content-between border-top pt-1 fw-bold">
                  <span>Service Total</span>
                  <span>${formatINR(totalEstimate)}</span>
                </div>
              </div>`
                : ""
            }

            <div class="d-flex justify-content-between align-items-center mt-3 pt-2 border-top small text-slate-500">
              <span>Created: ${formatDisplayDate(job.createdAt)}</span>
              <span>Updated: ${formatDisplayDate(job.updatedAt)}</span>
            </div>
          </div>
        </div>`;
    })
    .join("");
}

/**
 * Renders the owner's historical maintenanceLogs table.
 */
function renderMaintenanceLogs() {
  const tbody = document.getElementById("owner-logs-tbody");
  if (logsList.length === 0) {
    tbody.innerHTML = `<tr><td colspan="6" class="text-center text-slate-500 py-4">No completed maintenance logs recorded yet.</td></tr>`;
    return;
  }

  tbody.innerHTML = logsList
    .map(
      (log) => `
      <tr>
        <td class="fw-semibold">${formatDisplayDate(log.serviceDate)}</td>
        <td><span class="badge bg-light text-dark border mono-code">${escapeHtml(log.regNumber)}</span></td>
        <td>${escapeHtml(log.serviceSummary)}</td>
        <td>${formatMileage(log.mileageAtService)}</td>
        <td>${formatMileage(log.nextDueMileage)}</td>
        <td>${formatDisplayDate(log.nextDueDate)}</td>
      </tr>`
    )
    .join("");
}

/**
 * Renders the owner's itemized bills table with View/Print Receipt actions.
 */
function renderBills() {
  const tbody = document.getElementById("owner-bills-tbody");
  if (billsList.length === 0) {
    tbody.innerHTML = `<tr><td colspan="7" class="text-center text-slate-500 py-4">No invoices issued yet.</td></tr>`;
    return;
  }

  tbody.innerHTML = billsList
    .map(
      (bill) => `
      <tr>
        <td class="mono-code fw-semibold">${escapeHtml(bill.billId)}</td>
        <td><span class="badge bg-light text-dark border mono-code">${escapeHtml(bill.regNumber)}</span></td>
        <td class="mono-code small text-slate-600">${escapeHtml(bill.jobCardId)}</td>
        <td>${formatDisplayDate(bill.createdAt)}</td>
        <td class="fw-bold">${formatINR(bill.totalAmount)}</td>
        <td>${getPaymentBadge(bill.paymentStatus)}</td>
        <td class="text-end">
          <button class="btn btn-outline-primary btn-sm view-receipt-btn" data-id="${escapeHtml(bill.billId)}">
            <i class="bi bi-receipt me-1"></i> View / Print
          </button>
        </td>
      </tr>`
    )
    .join("");

  tbody.querySelectorAll(".view-receipt-btn").forEach((btn) => {
    btn.addEventListener("click", () => {
      const bill = billsList.find((b) => b.billId === btn.dataset.id);
      if (!bill) return;
      const linkedJob = jobCardsList.find((j) => j.jobCardId === bill.jobCardId) || null;
      activeReceiptContext = { bill, jobCard: linkedJob };
      document.getElementById("receipt-modal-body").innerHTML = buildReceiptHtml(bill, linkedJob);
      receiptModal.show();
    });
  });
}

/**
 * Updates the Vehicle dropdown inside the Book Service modal.
 */
function populateBookingVehicleSelect() {
  const select = document.getElementById("booking-vehicle-id");
  const currentVal = select.value;
  select.innerHTML =
    `<option value="">Choose a registered vehicle...</option>` +
    vehiclesList
      .map(
        (v) =>
          `<option value="${escapeHtml(v.vehicleId)}">${escapeHtml(v.regNumber)} — ${escapeHtml(
            v.makeModel
          )}</option>`
      )
      .join("");
  if (currentVal) select.value = currentVal;
}

/**
 * Opens Add or Edit Vehicle Modal and populates fields.
 */
function openVehicleModal(vehicleId = null) {
  const form = document.getElementById("vehicle-form");
  form.reset();
  document.getElementById("vehicle-id").value = "";

  if (vehicleId) {
    const v = vehiclesList.find((item) => item.vehicleId === vehicleId);
    if (!v) return;
    document.getElementById("vehicleModalTitle").textContent = "Edit Vehicle";
    document.getElementById("vehicle-id").value = v.vehicleId;
    document.getElementById("veh-reg").value = v.regNumber;
    document.getElementById("veh-type").value = v.vehicleType;
    document.getElementById("veh-make-model").value = v.makeModel;
    document.getElementById("veh-current-mileage").value = v.currentMileage;
    document.getElementById("veh-last-mileage").value = v.lastServiceMileage;
    document.getElementById("veh-last-date").value = v.lastServiceDate;
  } else {
    document.getElementById("vehicleModalTitle").textContent = "Register Vehicle";
    document.getElementById("veh-last-date").value = todayISO();
    document.getElementById("veh-current-mileage").value = 0;
    document.getElementById("veh-last-mileage").value = 0;
  }

  updateNextServicePreview();
  vehicleModal.show();
}

/**
 * Updates the live +5,000 km / +6 months preview inside the Vehicle form.
 */
function updateNextServicePreview() {
  const lastMileage = Number(document.getElementById("veh-last-mileage").value) || 0;
  const lastDate = document.getElementById("veh-last-date").value || todayISO();
  const { nextServiceDueMileage, nextServiceDueDate } = calculateNextService(lastDate, lastMileage);

  document.getElementById("preview-due-mileage").textContent = formatMileage(nextServiceDueMileage);
  document.getElementById("preview-due-date").textContent = formatDisplayDate(nextServiceDueDate);
}

/**
 * Opens the Book Service Modal, optionally pre-selecting a vehicle.
 */
function openBookingModal(preselectedVehicleId = "") {
  if (vehiclesList.length === 0) {
    showToast("Please register a vehicle before booking a service.", "warning");
    openVehicleModal();
    return;
  }

  const form = document.getElementById("book-service-form");
  form.reset();
  populateBookingVehicleSelect();

  if (preselectedVehicleId) {
    const select = document.getElementById("booking-vehicle-id");
    select.value = preselectedVehicleId;
    const v = vehiclesList.find((item) => item.vehicleId === preselectedVehicleId);
    if (v) document.getElementById("booking-mileage").value = v.currentMileage;
  }

  bookServiceModal.show();
}

/**
 * Binds UI button clicks, form submissions, and receipt print/download actions.
 */
function bindEventHandlers() {
  document.getElementById("open-add-vehicle-btn").addEventListener("click", () => openVehicleModal());
  document.getElementById("open-book-service-btn").addEventListener("click", () => openBookingModal());

  // Live preview of next service due mileage & date
  document.getElementById("veh-last-mileage").addEventListener("input", updateNextServicePreview);
  document.getElementById("veh-last-date").addEventListener("change", updateNextServicePreview);

  // Sync current mileage when user selects a vehicle in booking form
  document.getElementById("booking-vehicle-id").addEventListener("change", (e) => {
    const v = vehiclesList.find((item) => item.vehicleId === e.target.value);
    if (v) document.getElementById("booking-mileage").value = v.currentMileage;
  });

  // Save Vehicle (Create or Update in Firestore `vehicles` collection)
  document.getElementById("vehicle-form").addEventListener("submit", async (e) => {
    e.preventDefault();
    const saveBtn = document.getElementById("save-vehicle-btn");
    saveBtn.disabled = true;

    try {
      const existingId = document.getElementById("vehicle-id").value;
      const regNumber = document.getElementById("veh-reg").value.trim().toUpperCase();
      const vehicleType = document.getElementById("veh-type").value;
      const makeModel = document.getElementById("veh-make-model").value.trim();
      const currentMileage = Number(document.getElementById("veh-current-mileage").value);
      const lastServiceMileage = Number(document.getElementById("veh-last-mileage").value);
      const lastServiceDate = document.getElementById("veh-last-date").value;

      const { nextServiceDueMileage, nextServiceDueDate } = calculateNextService(
        lastServiceDate,
        lastServiceMileage
      );

      const payload = {
        ownerId: currentUser.uid,
        ownerName: currentProfile.name,
        regNumber,
        makeModel,
        vehicleType,
        currentMileage,
        lastServiceDate,
        lastServiceMileage,
        nextServiceDueMileage,
        nextServiceDueDate
      };

      if (existingId) {
        await updateDoc(doc(db, "vehicles", existingId), payload);
        showToast("Vehicle updated successfully.", "success");
      } else {
        const newVehicleRef = doc(collection(db, "vehicles"));
        await setDoc(newVehicleRef, {
          vehicleId: newVehicleRef.id,
          ...payload
        });
        showToast("Vehicle registered successfully!", "success");
      }

      vehicleModal.hide();
    } catch (err) {
      showToast("Could not save vehicle: " + err.message, "danger");
    } finally {
      saveBtn.disabled = false;
    }
  });

  // Submit Service Request -> creates a `Pending` jobCard and updates vehicle mileage atomically
  document.getElementById("book-service-form").addEventListener("submit", async (e) => {
    e.preventDefault();
    const submitBtn = document.getElementById("submit-booking-btn");
    submitBtn.disabled = true;

    try {
      const vehicleId = document.getElementById("booking-vehicle-id").value;
      const currentMileage = Number(document.getElementById("booking-mileage").value);
      const complaint = document.getElementById("booking-complaint").value.trim();
      const vehicle = vehiclesList.find((v) => v.vehicleId === vehicleId);

      if (!vehicle) throw new Error("Please select a valid vehicle.");

      const batch = writeBatch(db);
      const newJobRef = doc(collection(db, "jobCards"));

      // Create job card with initial "Pending" status
      batch.set(newJobRef, {
        jobCardId: newJobRef.id,
        vehicleId: vehicle.vehicleId,
        regNumber: vehicle.regNumber,
        makeModel: vehicle.makeModel,
        ownerId: currentUser.uid,
        ownerName: currentProfile.name,
        mechanicId: "",
        mechanicName: "Unassigned",
        complaint,
        currentMileage,
        status: "Pending",
        mechanicNotes: "",
        partsUsed: [],
        laborCharge: 0,
        createdAt: serverTimestamp(),
        updatedAt: serverTimestamp()
      });

      // Keep vehicle's odometer reading up to date if higher
      if (currentMileage > Number(vehicle.currentMileage || 0)) {
        batch.update(doc(db, "vehicles", vehicle.vehicleId), {
          currentMileage
        });
      }

      await batch.commit();
      bookServiceModal.hide();
      showToast("Service request booked! Status: Pending.", "success");
    } catch (err) {
      showToast("Booking failed: " + err.message, "danger");
    } finally {
      submitBtn.disabled = false;
    }
  });

  // Receipt Print & Download Actions
  document.getElementById("print-receipt-btn").addEventListener("click", () => {
    printCurrentReceipt();
  });

  document.getElementById("download-receipt-btn").addEventListener("click", () => {
    if (!activeReceiptContext) return;
    downloadReceiptFile(activeReceiptContext.bill, activeReceiptContext.jobCard);
  });
}

initOwnerDashboard();
