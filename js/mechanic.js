/**
 * js/mechanic.js
 * ---------------------------------------------------------------------------
 * Service Mechanic Dashboard Logic for Vehicle Service and Maintenance
 * Management System:
 * - Protected by RBAC (only role === "mechanic" may access)
 * - Real-time `onSnapshot` listener for jobCards assigned to currentUser.uid
 * - Enforces valid sequential status transitions: Pending -> In Service -> Completed
 * - Displays assigned tasks and logs mechanic work notes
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
  formatMileage,
  calculateNextService,
  todayISO,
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
 * Station Admin handles Completed -> Delivered after billing.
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
 * Renders a simple list of assigned tasks if present on the job card.
 */
function renderTasksHtml(tasks) {
  if (!Array.isArray(tasks) || tasks.length === 0) return "";
  const items = tasks
    .map((task) => {
      const label = typeof task === "string" ? task : task?.title || task?.name || "";
      if (!label) return "";
      const done = typeof task === "object" && Boolean(task?.completed);
      return `<li class="${done ? "text-decoration-line-through text-slate-500" : ""}">${escapeHtml(label)}</li>`;
    })
    .filter(Boolean)
    .join("");

  if (!items) return "";
  return `
    <div class="mt-2 pt-2 border-top">
      <strong>Assigned Tasks:</strong>
      <ul class="mb-0 mt-1 ps-3">${items}</ul>
    </div>`;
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
      const cardId = job.jobCardId || job.id;
      const customerLabel = job.customerName || job.ownerName || "Walk-In Customer";

      let actionButtons = "";
      if (job.status === "Pending") {
        actionButtons = `
          <button class="btn btn-primary btn-sm fw-semibold start-service-btn" data-id="${escapeHtml(
            cardId
          )}">
            <i class="bi bi-play-circle me-1"></i> Start Service (In Service)
          </button>`;
      } else if (job.status === "In Service") {
        actionButtons = `
          <button class="btn btn-outline-primary btn-sm fw-semibold open-worklog-btn" data-id="${escapeHtml(
            cardId
          )}">
            <i class="bi bi-pencil-square me-1"></i> Log Work / Complete Job
          </button>`;
      } else if (job.status === "Completed") {
        actionButtons = `<span class="text-success small fw-semibold"><i class="bi bi-check-circle me-1"></i>Completed — Awaiting Station Admin Billing</span>`;
      } else {
        actionButtons = `<span class="text-slate-500 small fw-semibold"><i class="bi bi-check2-all me-1"></i>Delivered</span>`;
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
                    Customer: <strong>${escapeHtml(customerLabel)}</strong> &bull;
                    Mileage: ${formatMileage(job.currentMileage)}
                  </div>
                </div>
                ${getJobStatusBadge(job.status)}
              </div>

              ${getJobStepperHtml(job.status)}

              <div class="mt-3 p-3 rounded-3 bg-light border small">
                <div class="mb-1"><strong>Reported Issue:</strong> ${escapeHtml(job.complaint)}</div>
                ${renderTasksHtml(job.tasks)}
                ${
                  job.mechanicNotes
                    ? `<div class="mt-2 pt-2 border-top"><strong>Work Notes:</strong> ${escapeHtml(
                        job.mechanicNotes
                      )}</div>`
                    : ""
                }
              </div>
            </div>

            <div class="d-flex flex-wrap justify-content-between align-items-center gap-2 mt-3 pt-3 border-top">
              <span class="small text-slate-500 mono-code">#${escapeHtml(cardId)}</span>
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
 * Opens the Repair Tasks & Work Notes Modal for an `In Service` job card.
 */
function openWorkLogModal(jobCardId) {
  const job = assignedJobs.find((j) => (j.jobCardId || j.id) === jobCardId);
  if (!job || job.status !== "In Service") {
    showToast("Only jobs currently In Service can be edited.", "warning");
    return;
  }

  document.getElementById("worklog-jobcard-id").value = job.jobCardId || job.id;
  document.getElementById("worklog-subtitle").textContent = `${job.regNumber} — ${job.makeModel}`;
  document.getElementById("worklog-complaint-text").textContent = job.complaint || "—";
  document.getElementById("worklog-notes").value = job.mechanicNotes || "";

  const tasksContainer = document.getElementById("worklog-tasks-container");
  if (tasksContainer) {
    if (Array.isArray(job.tasks) && job.tasks.length > 0) {
      tasksContainer.innerHTML = `<ul class="mb-0 ps-3">${job.tasks
        .map((t) => `<li>${escapeHtml(typeof t === "string" ? t : t?.title || t?.name || "")}</li>`)
        .join("")}</ul>`;
    } else {
      tasksContainer.textContent = "No specific task checklist items listed.";
    }
  }

  workLogModal.show();
}

/**
 * Saves work notes while keeping the job card `In Service`.
 */
async function saveWorkProgress() {
  const jobCardId = document.getElementById("worklog-jobcard-id").value;
  const mechanicNotes = document.getElementById("worklog-notes").value.trim();

  const job = assignedJobs.find((j) => (j.jobCardId || j.id) === jobCardId);
  if (!job || job.status !== "In Service") {
    throw new Error("Job must be In Service to save work progress.");
  }

  await updateDoc(doc(db, "jobCards", jobCardId), {
    mechanicNotes,
    updatedAt: serverTimestamp()
  });
}

/**
 * Transitions `In Service` -> `Completed` atomically via Firestore `runTransaction`:
 * 1. Validates sequential transition (`In Service -> Completed`)
 * 2. Updates jobCard status and mechanicNotes
 * 3. Creates a new document in `maintenanceLogs` (safely defaulting `ownerId` to `null` for walk-ins)
 * 4. Updates the vehicle's `lastServiceDate`, `lastServiceMileage`,
 *    `nextServiceDueMileage` (+5,000 km), and `nextServiceDueDate` (+6 months)
 */
async function completeServiceJob() {
  const jobCardId = document.getElementById("worklog-jobcard-id").value;
  const mechanicNotes = document.getElementById("worklog-notes").value.trim();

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
    const vehicleRef = jobData.vehicleId ? doc(db, "vehicles", jobData.vehicleId) : null;
    const vehicleSnap = vehicleRef ? await transaction.get(vehicleRef) : null;

    const serviceDate = todayISO();
    const vehicleMileage = vehicleSnap?.exists() ? Number(vehicleSnap.data().currentMileage) || 0 : 0;
    const mileageAtService = Math.max(Number(jobData.currentMileage) || 0, vehicleMileage);
    const { nextServiceDueMileage, nextServiceDueDate } = calculateNextService(
      serviceDate,
      mileageAtService
    );

    // 1. Mark Job Card Completed
    transaction.update(jobRef, {
      status: "Completed",
      mechanicNotes,
      updatedAt: serverTimestamp()
    });

    // 2. Automatically log entry in `maintenanceLogs` (ownerId defaults to null for walk-in records)
    transaction.set(newLogRef, {
      logId: newLogRef.id,
      vehicleId: jobData.vehicleId || null,
      regNumber: jobData.regNumber || "",
      ownerId: jobData.ownerId ?? null,
      jobCardId: jobData.jobCardId || jobSnap.id,
      serviceSummary: mechanicNotes,
      serviceDate,
      mileageAtService,
      nextDueMileage: nextServiceDueMileage,
      nextDueDate: nextServiceDueDate
    });

    // 3. Update vehicle's service schedule if vehicle exists
    if (vehicleSnap?.exists()) {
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

  // Save Progress (remains In Service)
  document.getElementById("worklog-form").addEventListener("submit", async (e) => {
    e.preventDefault();
    const btn = document.getElementById("save-progress-btn");
    btn.disabled = true;
    try {
      await saveWorkProgress();
      workLogModal.hide();
      showToast("Work notes saved.", "success");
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