/**
 * js/mechanic.js
 * ---------------------------------------------------------------------------
 * Service Mechanic Dashboard Logic:
 * - Protected by RBAC (only role === "mechanic" may access)
 * - Real-time `onSnapshot` listener for jobCards assigned to currentUser.uid
 * - Enforces valid sequential status transitions: Pending -> In Service -> Completed
 * - Logs mechanic work notes, replaced parts [{ name, cost }], and labor charge
 * - Atomically records a `maintenanceLogs` entry and updates vehicle service
 *   schedule (+5,000 km / +6 months) when a job is marked Completed
 */

import {
  collection,
  doc,
  query,
  where,
  onSnapshot,
  updateDoc,
  runTransaction,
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
  getJobStatusBadge,
  getJobStepperHtml,
  showToast
} from "./utils.js";

let currentUser = null;
let assignedJobs = [];
let activeFilter = "ALL";
let workLogModal = null;

/**
 * Sequential transition rules enforced by Mechanic Portal:
 * Mechanics can ONLY advance Pending -> In Service and In Service -> Completed.
 * Admin handles Completed -> Delivered after billing.
 */
const VALID_MECHANIC_TRANSITIONS = {
  Pending: ["In Service"],
  "In Service": ["Completed"],
  Completed: [],
  Delivered: []
};

async function initMechanicDashboard() {
  try {
    const session = await protectDashboardPage("mechanic");
    currentUser = session.user;

    workLogModal = new window.bootstrap.Modal(document.getElementById("workLogModal"));

    bindEventHandlers();
    startRealtimeListener();
  } catch (err) {
    console.error("Failed to initialize Mechanic Dashboard:", err);
  }
}

/**
 * Listens in real time to job cards where `mechanicId == currentUser.uid`.
 */
function startRealtimeListener() {
  const jobsQuery = query(
    collection(db, "jobCards"),
    where("mechanicId", "==", currentUser.uid)
  );

  onSnapshot(
    jobsQuery,
    (snapshot) => {
      assignedJobs = snapshot.docs.map((d) => ({ id: d.id, ...d.data() }));
      assignedJobs.sort((a, b) => (b.updatedAt?.toMillis?.() || 0) - (a.updatedAt?.toMillis?.() || 0));
      updateMechanicKpis();
      renderAssignedJobs();
    },
    (error) => showToast("Error loading assigned jobs: " + error.message, "danger")
  );
}

/**
 * Updates top KPI counters for the mechanic.
 */
function updateMechanicKpis() {
  document.getElementById("mech-kpi-total").textContent = assignedJobs.length;
  document.getElementById("mech-kpi-pending").textContent = assignedJobs.filter(
    (j) => j.status === "Pending"
  ).length;
  document.getElementById("mech-kpi-inservice").textContent = assignedJobs.filter(
    (j) => j.status === "In Service"
  ).length;
  document.getElementById("mech-kpi-completed").textContent = assignedJobs.filter(
    (j) => j.status === "Completed" || j.status === "Delivered"
  ).length;
}

/**
 * Renders filtered assigned job cards with role-enforced action buttons.
 */
function renderAssignedJobs() {
  const container = document.getElementById("mechanic-jobcards-list");
  const filtered =
    activeFilter === "ALL"
      ? assignedJobs
      : assignedJobs.filter((j) => j.status === activeFilter);

  if (filtered.length === 0) {
    container.innerHTML = `
      <div class="col-12">
        <div class="surface-card empty-state">
          <i class="bi bi-clipboard2-check"></i>
          <h6 class="fw-bold text-dark">No Job Cards Found</h6>
          <p class="small mb-0">No assigned jobs match the current filter (${escapeHtml(activeFilter)}).</p>
        </div>
      </div>`;
    return;
  }

  container.innerHTML = filtered
    .map((job) => {
      const parts = Array.isArray(job.partsUsed) ? job.partsUsed : [];
      const partsSubtotal = parts.reduce((sum, p) => sum + (Number(p.cost) || 0), 0);
      const totalEstimate = partsSubtotal + (Number(job.laborCharge) || 0);

      let actionButtons = "";
      if (job.status === "Pending") {
        actionButtons = `
          <button class="btn btn-primary btn-sm fw-semibold start-service-btn" data-id="${escapeHtml(
            job.jobCardId
          )}">
            <i class="bi bi-play-circle me-1"></i> Start Service (In Service)
          </button>`;
      } else if (job.status === "In Service") {
        actionButtons = `
          <button class="btn btn-outline-primary btn-sm fw-semibold open-worklog-btn" data-id="${escapeHtml(
            job.jobCardId
          )}">
            <i class="bi bi-pencil-square me-1"></i> Log Work / Complete Job
          </button>`;
      } else if (job.status === "Completed") {
        actionButtons = `<span class="text-success small fw-semibold"><i class="bi bi-check-circle me-1"></i>Completed — Awaiting Admin Billing</span>`;
      } else {
        actionButtons = `<span class="text-slate-500 small fw-semibold"><i class="bi bi-check2-all me-1"></i>Delivered to Owner</span>`;
      }

      return `
        <div class="col-lg-6">
          <div class="surface-card p-4 h-100 d-flex flex-column justify-content-between">
            <div>
              <div class="d-flex justify-content-between align-items-start gap-2 mb-2">
                <div>
                  <div class="d-flex align-items-center gap-2 flex-wrap">
                    <h5 class="fw-bold mb-0">${escapeHtml(job.makeModel)}</h5>
                    <span class="badge bg-light text-dark border mono-code">${escapeHtml(job.regNumber)}</span>
                  </div>
                  <div class="small text-slate-500 mt-1">
                    Owner: <strong>${escapeHtml(job.ownerName)}</strong> &bull;
                    Mileage: ${formatMileage(job.currentMileage)}
                  </div>
                </div>
                ${getJobStatusBadge(job.status)}
              </div>

              ${getJobStepperHtml(job.status)}

              <div class="mt-3 p-3 rounded-3 bg-light border small">
                <div class="mb-1"><strong>Reported Issue:</strong> ${escapeHtml(job.complaint)}</div>
                ${
                  job.mechanicNotes
                    ? `<div class="mt-2 pt-2 border-top"><strong>Work Notes:</strong> ${escapeHtml(
                        job.mechanicNotes
                      )}</div>`
                    : ""
                }
              </div>

              ${
                parts.length > 0 || Number(job.laborCharge) > 0
                  ? `
                <div class="mt-3 small">
                  <div class="fw-semibold text-slate-600 mb-1">Parts &amp; Labor Summary</div>
                  <div class="d-flex justify-content-between text-slate-600">
                    <span>Parts (${parts.length} item${parts.length === 1 ? "" : "s"})</span>
                    <span>${formatINR(partsSubtotal)}</span>
                  </div>
                  <div class="d-flex justify-content-between text-slate-600">
                    <span>Labor Charge</span>
                    <span>${formatINR(job.laborCharge)}</span>
                  </div>
                  <div class="d-flex justify-content-between fw-bold border-top pt-1 mt-1">
                    <span>Total</span>
                    <span>${formatINR(totalEstimate)}</span>
                  </div>
                </div>`
                  : ""
              }
            </div>

            <div class="d-flex flex-wrap justify-content-between align-items-center gap-2 mt-3 pt-3 border-top">
              <span class="small text-slate-500 mono-code">#${escapeHtml(job.jobCardId)}</span>
              <div>${actionButtons}</div>
            </div>
          </div>
        </div>`;
    })
    .join("");

  // Wire "Start Service" buttons (Pending -> In Service)
  container.querySelectorAll(".start-service-btn").forEach((btn) => {
    btn.addEventListener("click", () => startServiceJob(btn.dataset.id, btn));
  });

  // Wire "Log Work / Complete Job" buttons (In Service)
  container.querySelectorAll(".open-worklog-btn").forEach((btn) => {
    btn.addEventListener("click", () => openWorkLogModal(btn.dataset.id));
  });
}

/**
 * Transitions a job card from `Pending` -> `In Service` inside a Firestore transaction
 * to validate sequential state progression server-side as well.
 */
async function startServiceJob(jobCardId, buttonEl) {
  buttonEl.disabled = true;
  try {
    const jobRef = doc(db, "jobCards", jobCardId);

    await runTransaction(db, async (transaction) => {
      const snap = await transaction.get(jobRef);
      if (!snap.exists()) throw new Error("Job card does not exist.");

      const data = snap.data();
      if (!VALID_MECHANIC_TRANSITIONS[data.status]?.includes("In Service")) {
        throw new Error(`Invalid transition: Cannot move from "${data.status}" to "In Service".`);
      }

      transaction.update(jobRef, {
        status: "In Service",
        updatedAt: serverTimestamp()
      });
    });

    showToast("Job started! Status updated to In Service.", "info");
  } catch (err) {
    showToast(err.message, "danger");
    buttonEl.disabled = false;
  }
}

/**
 * Opens the Work Log & Parts Modal for an `In Service` job card.
 */
function openWorkLogModal(jobCardId) {
  const job = assignedJobs.find((j) => j.jobCardId === jobCardId);
  if (!job || job.status !== "In Service") {
    showToast("Only jobs currently In Service can be edited.", "warning");
    return;
  }

  document.getElementById("worklog-jobcard-id").value = job.jobCardId;
  document.getElementById("worklog-subtitle").textContent = `${job.regNumber} — ${job.makeModel}`;
  document.getElementById("worklog-complaint-text").textContent = job.complaint || "—";
  document.getElementById("worklog-notes").value = job.mechanicNotes || "";
  document.getElementById("worklog-labor").value = Number(job.laborCharge) || 0;

  const partsContainer = document.getElementById("parts-rows-container");
  partsContainer.innerHTML = "";

  const existingParts = Array.isArray(job.partsUsed) ? job.partsUsed : [];
  if (existingParts.length > 0) {
    existingParts.forEach((p) => addPartRow(p.name, p.cost));
  } else {
    addPartRow();
  }

  recalculateWorkLogTotal();
  workLogModal.show();
}

/**
 * Dynamically appends a spare part row (Part Name + Cost in INR) to the modal.
 */
function addPartRow(name = "", cost = "") {
  const container = document.getElementById("parts-rows-container");
  const row = document.createElement("div");
  row.className = "row g-2 align-items-center part-row";
  row.innerHTML = `
    <div class="col-7">
      <input type="text" class="form-control form-control-sm part-name-input" placeholder="Part name (e.g., Synthetic Oil 5W-30)" value="${escapeHtml(
        name
      )}" />
    </div>
    <div class="col-4">
      <div class="input-group input-group-sm">
        <span class="input-group-text">₹</span>
        <input type="number" class="form-control part-cost-input" placeholder="Cost" min="0" step="1" value="${escapeHtml(
          cost
        )}" />
      </div>
    </div>
    <div class="col-1 text-end">
      <button type="button" class="btn btn-outline-danger btn-sm remove-part-btn" title="Remove part">
        <i class="bi bi-x-lg"></i>
      </button>
    </div>`;

  row.querySelector(".part-cost-input").addEventListener("input", recalculateWorkLogTotal);
  row.querySelector(".remove-part-btn").addEventListener("click", () => {
    row.remove();
    recalculateWorkLogTotal();
  });

  container.appendChild(row);
}

/**
 * Extracts valid non-empty spare parts from the modal rows.
 */
function collectPartsFromModal() {
  const rows = document.querySelectorAll("#parts-rows-container .part-row");
  const parts = [];
  rows.forEach((row) => {
    const name = row.querySelector(".part-name-input").value.trim();
    const cost = Number(row.querySelector(".part-cost-input").value) || 0;
    if (name) {
      parts.push({ name, cost });
    }
  });
  return parts;
}

/**
 * Updates live Parts + Labor total preview in the Work Log modal.
 */
function recalculateWorkLogTotal() {
  const parts = collectPartsFromModal();
  const partsTotal = parts.reduce((sum, p) => sum + (Number(p.cost) || 0), 0);
  const labor = Number(document.getElementById("worklog-labor").value) || 0;
  document.getElementById("worklog-total-preview").textContent = formatINR(partsTotal + labor);
}

/**
 * Saves work notes, parts, and labor while keeping the job card `In Service`.
 */
async function saveWorkProgress() {
  const jobCardId = document.getElementById("worklog-jobcard-id").value;
  const mechanicNotes = document.getElementById("worklog-notes").value.trim();
  const partsUsed = collectPartsFromModal();
  const laborCharge = Number(document.getElementById("worklog-labor").value) || 0;

  const job = assignedJobs.find((j) => j.jobCardId === jobCardId);
  if (!job || job.status !== "In Service") {
    throw new Error("Job must be In Service to save work progress.");
  }

  await updateDoc(doc(db, "jobCards", jobCardId), {
    mechanicNotes,
    partsUsed,
    laborCharge,
    updatedAt: serverTimestamp()
  });
}

/**
 * Transitions `In Service` -> `Completed` atomically via Firestore `runTransaction`:
 * 1. Validates sequential transition (`In Service -> Completed`)
 * 2. Updates jobCard status, notes, partsUsed, and laborCharge
 * 3. Creates a new document in `maintenanceLogs`
 * 4. Updates the vehicle's `lastServiceDate`, `lastServiceMileage`,
 *    `nextServiceDueMileage` (+5,000 km), and `nextServiceDueDate` (+6 months)
 */
async function completeServiceJob() {
  const jobCardId = document.getElementById("worklog-jobcard-id").value;
  const mechanicNotes = document.getElementById("worklog-notes").value.trim();
  const partsUsed = collectPartsFromModal();
  const laborCharge = Number(document.getElementById("worklog-labor").value) || 0;

  if (!mechanicNotes) {
    throw new Error("Please enter mechanic work notes / service summary before completing.");
  }

  const jobRef = doc(db, "jobCards", jobCardId);
  const newLogRef = doc(collection(db, "maintenanceLogs"));

  await runTransaction(db, async (transaction) => {
    // Read job card first
    const jobSnap = await transaction.get(jobRef);
    if (!jobSnap.exists()) throw new Error("Job card not found.");
    const jobData = jobSnap.data();

    // Enforce strict sequential transition
    if (!VALID_MECHANIC_TRANSITIONS[jobData.status]?.includes("Completed")) {
      throw new Error(`Invalid transition: Cannot move from "${jobData.status}" to "Completed".`);
    }

    // Read linked vehicle before performing any writes
    const vehicleRef = doc(db, "vehicles", jobData.vehicleId);
    const vehicleSnap = await transaction.get(vehicleRef);

    const serviceDate = todayISO();
    const vehicleMileage = vehicleSnap.exists() ? Number(vehicleSnap.data().currentMileage) || 0 : 0;
    const mileageAtService = Math.max(Number(jobData.currentMileage) || 0, vehicleMileage);
    const { nextServiceDueMileage, nextServiceDueDate } = calculateNextService(
      serviceDate,
      mileageAtService
    );

    // 1. Mark Job Card Completed
    transaction.update(jobRef, {
      status: "Completed",
      mechanicNotes,
      partsUsed,
      laborCharge,
      updatedAt: serverTimestamp()
    });

    // 2. Automatically log entry in `maintenanceLogs`
    transaction.set(newLogRef, {
      logId: newLogRef.id,
      vehicleId: jobData.vehicleId,
      regNumber: jobData.regNumber,
      ownerId: jobData.ownerId,
      jobCardId: jobData.jobCardId,
      serviceSummary: mechanicNotes,
      serviceDate,
      mileageAtService,
      nextDueMileage: nextServiceDueMileage,
      nextDueDate: nextServiceDueDate
    });

    // 3. Update vehicle's service schedule if vehicle still exists
    if (vehicleSnap.exists()) {
      transaction.update(vehicleRef, {
        currentMileage: mileageAtService,
        lastServiceDate: serviceDate,
        lastServiceMileage: mileageAtService,
        nextServiceDueMileage,
        nextServiceDueDate
      });
    }
  });
}

function bindEventHandlers() {
  // Filter pills
  const filterGroup = document.getElementById("mech-filter-pills");
  filterGroup.querySelectorAll("button").forEach((btn) => {
    btn.addEventListener("click", () => {
      filterGroup.querySelectorAll("button").forEach((b) => {
        b.classList.remove("btn-dark", "active");
        b.classList.add("btn-outline-secondary");
      });
      btn.classList.remove("btn-outline-secondary");
      btn.classList.add("btn-dark", "active");
      activeFilter = btn.dataset.filter;
      renderAssignedJobs();
    });
  });

  // Add part row button & labor change preview
  document.getElementById("add-part-row-btn").addEventListener("click", () => addPartRow());
  document.getElementById("worklog-labor").addEventListener("input", recalculateWorkLogTotal);

  // Save Progress (remains In Service)
  document.getElementById("worklog-form").addEventListener("submit", async (e) => {
    e.preventDefault();
    const btn = document.getElementById("save-progress-btn");
    btn.disabled = true;
    try {
      await saveWorkProgress();
      workLogModal.hide();
      showToast("Work notes & parts saved.", "success");
    } catch (err) {
      showToast(err.message, "danger");
    } finally {
      btn.disabled = false;
    }
  });

  // Mark Completed (In Service -> Completed + Maintenance Log + Vehicle Update)
  document.getElementById("mark-completed-btn").addEventListener("click", async () => {
    const btn = document.getElementById("mark-completed-btn");
    btn.disabled = true;
    try {
      await completeServiceJob();
      workLogModal.hide();
      showToast("Job marked Completed! Maintenance log & next due schedule updated.", "success");
    } catch (err) {
      showToast(err.message, "danger");
    } finally {
      btn.disabled = false;
    }
  });
}

initMechanicDashboard();
