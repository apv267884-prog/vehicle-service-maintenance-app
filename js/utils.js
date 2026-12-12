/**
 * js/utils.js
 * ---------------------------------------------------------------------------
 * Shared helper functions for Vehicle Service and Maintenance Management
 * System: formatting, XSS-safe rendering, maintenance due calculations,
 * status badges, Bootstrap toasts, and receipt rendering/printing/downloading.
 */

/**
 * Escapes special HTML characters to prevent XSS when inserting user data
 * into template literals.
 */
export function escapeHtml(value) {
  if (value === null || value === undefined) return "";
  return String(value)
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

/**
 * Formats a numeric value in Indian Rupees (INR).
 */
export function formatINR(amount) {
  const numeric = Number(amount) || 0;
  return new Intl.NumberFormat("en-IN", {
    style: "currency",
    currency: "INR",
    minimumFractionDigits: 2,
    maximumFractionDigits: 2
  }).format(numeric);
}

/**
 * Formats odometer/mileage numbers with Indian grouping (e.g., 45,000 km).
 */
export function formatMileage(km) {
  const numeric = Number(km) || 0;
  return `${new Intl.NumberFormat("en-IN").format(numeric)} km`;
}

/**
 * Returns today's local date in ISO format ("YYYY-MM-DD").
 */
export function todayISO() {
  const now = new Date();
  const y = now.getFullYear();
  const m = String(now.getMonth() + 1).padStart(2, "0");
  const d = String(now.getDate()).padStart(2, "0");
  return `${y}-${m}-${d}`;
}

/**
 * Safely adds a number of calendar months to a "YYYY-MM-DD" date string.
 * Clamps to the last valid day of the target month (e.g., Aug 31 + 6m -> Feb 28/29).
 */
export function addMonthsISO(dateStr, months = 6) {
  if (!dateStr) return todayISO();
  const [year, month, day] = dateStr.split("-").map(Number);
  if (!year || !month || !day) return todayISO();

  const targetMonthIndex = month - 1 + months;
  const targetYear = year + Math.floor(targetMonthIndex / 12);
  const normalizedMonth = ((targetMonthIndex % 12) + 12) % 12;

  const maxDayInMonth = new Date(targetYear, normalizedMonth + 1, 0).getDate();
  const clampedDay = Math.min(day, maxDayInMonth);

  const mm = String(normalizedMonth + 1).padStart(2, "0");
  const dd = String(clampedDay).padStart(2, "0");
  return `${targetYear}-${mm}-${dd}`;
}

/**
 * Computes next service due mileage (+5,000 km) and date (+6 months).
 */
export function calculateNextService(lastServiceDate, lastServiceMileage) {
  const baseMileage = Number(lastServiceMileage) || 0;
  const baseDate = lastServiceDate || todayISO();
  return {
    nextServiceDueMileage: baseMileage + 5000,
    nextServiceDueDate: addMonthsISO(baseDate, 6)
  };
}

/**
 * Formats either a "YYYY-MM-DD" string, JS Date, or Firestore Timestamp for UI display.
 */
export function formatDisplayDate(value) {
  if (!value) return "—";
  let dateObj;
  if (typeof value === "string") {
    const parts = value.split("-");
    if (parts.length === 3 && value.length === 10) {
      dateObj = new Date(Number(parts[0]), Number(parts[1]) - 1, Number(parts[2]));
    } else {
      dateObj = new Date(value);
    }
  } else if (typeof value?.toDate === "function") {
    dateObj = value.toDate();
  } else if (value instanceof Date) {
    dateObj = value;
  } else {
    return "—";
  }

  if (Number.isNaN(dateObj.getTime())) return "—";
  return dateObj.toLocaleDateString("en-IN", {
    day: "2-digit",
    month: "short",
    year: "numeric"
  });
}

/**
 * Evaluates automated maintenance reminder status for a vehicle:
 * - Mileage: Overdue if currentMileage > nextServiceDueMileage;
 *            Due Soon if within 500 km (remainingKm <= 500).
 * - Date:    Overdue if today > nextServiceDueDate;
 *            Due Soon if within 15 days (remainingDays <= 15).
 */
export function getMaintenanceReminder(vehicle) {
  const currentKm = Number(vehicle.currentMileage) || 0;
  const dueKm = Number(vehicle.nextServiceDueMileage) || 0;
  const remainingKm = dueKm - currentKm;

  let mileageLevel = 0;
  let mileageMsg = "";

  if (dueKm > 0) {
    if (currentKm > dueKm) {
      mileageLevel = 2;
      mileageMsg = `Exceeded by ${formatMileage(currentKm - dueKm)}`;
    } else if (remainingKm <= 500) {
      mileageLevel = 1;
      mileageMsg = `${formatMileage(remainingKm)} left`;
    }
  }

  let dateLevel = 0;
  let dateMsg = "";
  let remainingDays = null;

  if (vehicle.nextServiceDueDate) {
    const todayParts = todayISO().split("-").map(Number);
    const dueParts = vehicle.nextServiceDueDate.split("-").map(Number);
    const todayUtc = Date.UTC(todayParts[0], todayParts[1] - 1, todayParts[2]);
    const dueUtc = Date.UTC(dueParts[0], dueParts[1] - 1, dueParts[2]);
    remainingDays = Math.round((dueUtc - todayUtc) / (1000 * 60 * 60 * 24));

    if (remainingDays < 0) {
      dateLevel = 2;
      dateMsg = `${Math.abs(remainingDays)} day(s) past due`;
    } else if (remainingDays <= 15) {
      dateLevel = 1;
      dateMsg = remainingDays === 0 ? "Due today" : `Due in ${remainingDays} day(s)`;
    }
  }

  const finalLevel = Math.max(mileageLevel, dateLevel);
  const reasons = [mileageMsg, dateMsg].filter(Boolean);

  if (finalLevel === 2) {
    return {
      status: "Overdue",
      badgeClass: "bg-danger-subtle text-danger-emphasis border border-danger-subtle",
      icon: "bi-exclamation-octagon-fill",
      reason: reasons.join(" • ") || "Service overdue",
      remainingKm,
      remainingDays
    };
  }

  if (finalLevel === 1) {
    return {
      status: "Due Soon",
      badgeClass: "bg-warning-subtle text-warning-emphasis border border-warning-subtle",
      icon: "bi-exclamation-triangle-fill",
      reason: reasons.join(" • ") || "Upcoming service due",
      remainingKm,
      remainingDays
    };
  }

  return {
    status: "Up to Date",
    badgeClass: "bg-success-subtle text-success-emphasis border border-success-subtle",
    icon: "bi-check-circle-fill",
    reason: "Within service schedule",
    remainingKm,
    remainingDays
  };
}

/**
 * Returns HTML for a Job Card status badge:
 * Pending = warning, In Service = info, Completed = success, Delivered = secondary.
 */
export function getJobStatusBadge(status) {
  const map = {
    Pending: "bg-warning text-dark",
    "In Service": "bg-info text-dark",
    Completed: "bg-success text-white",
    Delivered: "bg-secondary text-white"
  };
  const cls = map[status] || "bg-light text-dark border";
  return `<span class="badge badge-status ${cls}">${escapeHtml(status || "Unknown")}</span>`;
}

/**
 * Returns HTML for a sequential progress bar on job cards.
 */
export function getJobStepperHtml(status) {
  const stages = ["Pending", "In Service", "Completed", "Delivered"];
  const currentIndex = stages.indexOf(status);

  return `
    <div class="status-stepper mt-2">
      ${stages
        .map((stage, idx) => {
          let stateClass = "";
          if (idx < currentIndex) stateClass = "done";
          else if (idx === currentIndex) stateClass = "active";
          return `<span class="status-step ${stateClass}">${escapeHtml(stage)}</span>`;
        })
        .join('<i class="bi bi-chevron-right text-slate-500 small"></i>')}
    </div>
  `;
}

/**
 * Returns HTML for a payment status badge.
 */
export function getPaymentBadge(paymentStatus) {
  if (paymentStatus === "Paid") {
    return `<span class="badge badge-status bg-success text-white"><i class="bi bi-check2-circle me-1"></i>Paid</span>`;
  }
  return `<span class="badge badge-status bg-warning text-dark"><i class="bi bi-hourglass-split me-1"></i>Pending</span>`;
}

/**
 * Displays a Bootstrap 5 toast notification at the bottom-right corner.
 */
export function showToast(message, variant = "primary") {
  let container = document.getElementById("app-toast-container");
  if (!container) {
    container = document.createElement("div");
    container.id = "app-toast-container";
    container.className = "toast-container position-fixed bottom-0 end-0 p-3";
    container.style.zIndex = "2100";
    document.body.appendChild(container);
  }

  const colorMap = {
    success: "text-bg-success",
    danger: "text-bg-danger",
    warning: "text-bg-warning",
    info: "text-bg-info",
    primary: "text-bg-dark"
  };

  const toastEl = document.createElement("div");
  toastEl.className = `toast align-items-center ${colorMap[variant] || "text-bg-dark"} border-0 shadow`;
  toastEl.setAttribute("role", "alert");
  toastEl.innerHTML = `
    <div class="d-flex">
      <div class="toast-body fw-medium">${escapeHtml(message)}</div>
      <button type="button" class="btn-close btn-close-white me-2 m-auto" data-bs-dismiss="toast" aria-label="Close"></button>
    </div>
  `;

  container.appendChild(toastEl);
  if (window.bootstrap?.Toast) {
    const toast = new window.bootstrap.Toast(toastEl, { delay: 4000 });
    toast.show();
    toastEl.addEventListener("hidden.bs.toast", () => toastEl.remove());
  } else {
    setTimeout(() => toastEl.remove(), 4000);
  }
}

/**
 * Builds the HTML markup for an itemized service invoice/receipt.
 */
export function buildReceiptHtml(bill, jobCard = null) {
  const items = Array.isArray(bill.items) ? bill.items : [];
  const partsSubtotal = items.reduce((sum, item) => sum + (Number(item.amount) || 0), 0);
  const labor = Number(bill.laborCharge) || 0;
  const total = Number(bill.totalAmount) || partsSubtotal + labor;
  const customerName = bill.customerName || bill.ownerName || "Walk-In Customer";
  const customerPhone = bill.customerPhone || jobCard?.customerPhone || "";

  const itemRows =
    items.length > 0
      ? items
          .map(
            (item, idx) => `
          <tr>
            <td>${idx + 1}</td>
            <td>${escapeHtml(item.description || "Replaced Part")}</td>
            <td class="text-end">${formatINR(item.amount)}</td>
          </tr>`
          )
          .join("")
      : `
          <tr>
            <td colspan="3" class="text-center text-muted py-3">No spare parts billed</td>
          </tr>`;

  return `
    <div class="receipt-box">
      <div class="receipt-header d-flex flex-wrap justify-content-between align-items-start gap-3">
        <div>
          <h4 class="fw-bold mb-1">Vehicle Service and Maintenance Management System</h4>
          <p class="text-slate-500 small mb-0">Itemized Service Invoice &amp; Maintenance Receipt</p>
        </div>
        <div class="text-md-end">
          <div class="mono-code fw-bold">Invoice #${escapeHtml(bill.billId)}</div>
          <div class="small text-slate-500">Issued: ${formatDisplayDate(bill.createdAt)}</div>
          <div class="mt-1">${getPaymentBadge(bill.paymentStatus)}</div>
        </div>
      </div>

      <div class="row g-3 mb-4 small">
        <div class="col-sm-6">
          <div class="text-slate-500 text-uppercase fw-semibold mb-1" style="font-size: 0.72rem;">Customer Details</div>
          <div class="fw-semibold fs-6">${escapeHtml(customerName)}</div>
          ${
            customerPhone
              ? `<div class="text-slate-600">Phone: <span class="mono-code">${escapeHtml(customerPhone)}</span></div>`
              : ""
          }
        </div>
        <div class="col-sm-6 text-sm-end">
          <div class="text-slate-500 text-uppercase fw-semibold mb-1" style="font-size: 0.72rem;">Vehicle &amp; Job Reference</div>
          <div class="fw-semibold fs-6 mono-code">${escapeHtml(bill.regNumber || "—")}</div>
          <div class="text-slate-600">Job Card: <span class="mono-code">${escapeHtml(bill.jobCardId || "—")}</span></div>
          ${
            jobCard?.mechanicName
              ? `<div class="text-slate-600">Serviced By: ${escapeHtml(jobCard.mechanicName)}</div>`
              : ""
          }
        </div>
      </div>

      ${
        jobCard?.mechanicNotes || jobCard?.complaint || jobCard?.testDriveNotes
          ? `
        <div class="p-3 rounded-3 bg-light border mb-4 small">
          ${
            jobCard.complaint
              ? `<div class="mb-1"><strong>Reported Issue:</strong> ${escapeHtml(jobCard.complaint)}</div>`
              : ""
          }
          ${
            jobCard.testDriveNotes
              ? `<div class="mb-1"><strong>Test-Drive Notes:</strong> ${escapeHtml(jobCard.testDriveNotes)}</div>`
              : ""
          }
          ${
            jobCard.mechanicNotes
              ? `<div><strong>Work Performed:</strong> ${escapeHtml(jobCard.mechanicNotes)}</div>`
              : ""
          }
        </div>`
          : ""
      }

      <div class="table-responsive mb-3">
        <table class="table table-bordered align-middle mb-0">
          <thead class="table-light">
            <tr>
              <th style="width: 60px;">#</th>
              <th>Part / Service Description</th>
              <th class="text-end" style="width: 160px;">Amount (INR)</th>
            </tr>
          </thead>
          <tbody>
            ${itemRows}
            <tr>
              <td>—</td>
              <td class="fw-medium">Labor &amp; Service Charges</td>
              <td class="text-end">${formatINR(labor)}</td>
            </tr>
          </tbody>
          <tfoot>
            <tr class="table-light">
              <th colspan="2" class="text-end">Parts Subtotal</th>
              <th class="text-end">${formatINR(partsSubtotal)}</th>
            </tr>
            <tr class="table-light">
              <th colspan="2" class="text-end">Labor Charge</th>
              <th class="text-end">${formatINR(labor)}</th>
            </tr>
            <tr>
              <th colspan="2" class="text-end fs-6">Grand Total (INR)</th>
              <th class="text-end fs-5 text-primary">${formatINR(total)}</th>
            </tr>
          </tfoot>
        </table>
      </div>

      <div class="d-flex justify-content-between align-items-center pt-2 border-top small text-slate-500">
        <span>Next service recommended after +5,000 km or 6 months.</span>
        <span>Thank you for your visit.</span>
      </div>
    </div>
  `;
}

/**
 * Triggers a clean browser print dialog scoped to the receipt modal.
 */
export function printCurrentReceipt() {
  document.body.classList.add("printing-receipt");
  window.print();
  setTimeout(() => {
    document.body.classList.remove("printing-receipt");
  }, 500);
}

/**
 * Downloads a standalone printable HTML receipt file to the user's computer.
 */
export function downloadReceiptFile(bill, jobCard = null) {
  const bodyHtml = buildReceiptHtml(bill, jobCard);
  const fullHtml = `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="UTF-8" />
  <title>Invoice-${escapeHtml(bill.billId)}</title>
  <link href="https://cdn.jsdelivr.net/npm/bootstrap@5.3.3/dist/css/bootstrap.min.css" rel="stylesheet" />
  <style>
    body { background: #f8fafc; padding: 2rem; font-family: system-ui, sans-serif; }
    .receipt-box { max-width: 780px; margin: 0 auto; background: #fff; border: 1px solid #e2e8f0; border-radius: 12px; padding: 2rem; }
    .receipt-header { border-bottom: 2px dashed #e2e8f0; padding-bottom: 1rem; margin-bottom: 1.25rem; }
    .mono-code { font-family: monospace; }
  </style>
</head>
<body>
  ${bodyHtml}
</body>
</html>`;

  const blob = new Blob([fullHtml], { type: "text/html;charset=utf-8" });
  const url = URL.createObjectURL(blob);
  const link = document.createElement("a");
  link.href = url;
  link.download = `Service-Invoice-${bill.billId || "Receipt"}.html`;
  document.body.appendChild(link);
  link.click();
  link.remove();
  URL.revokeObjectURL(url);
}