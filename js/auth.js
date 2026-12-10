/**
 * js/auth.js
 * ---------------------------------------------------------------------------
 * Handles Firebase Authentication (Sign Up, Login, Logout), Firestore user
 * profile creation (`users/{uid}`), session state listening, and Role-Based
 * Access Control (RBAC) route protection across dashboards.
 */

import {
  createUserWithEmailAndPassword,
  signInWithEmailAndPassword,
  signOut,
  onAuthStateChanged,
  updateProfile
} from "https://www.gstatic.com/firebasejs/10.14.1/firebase-auth.js";
import {
  doc,
  getDoc,
  setDoc,
  serverTimestamp
} from "https://www.gstatic.com/firebasejs/10.14.1/firebase-firestore.js";
import { auth, db, isFirebaseConfigured } from "./firebase-config.js";
import { escapeHtml, showToast } from "./utils.js";

// Maps each user role to its dedicated dashboard page
export const ROLE_DASHBOARDS = {
  owner: "owner-dashboard.html",
  mechanic: "mechanic-dashboard.html",
  admin: "admin-dashboard.html"
};

// Flag to prevent onAuthStateChanged from redirecting before Firestore user doc is saved
let isAuthTransactionActive = false;

/**
 * Translates Firebase Auth error codes into clear, user-friendly messages.
 */
function formatAuthError(error) {
  const code = error?.code || "";
  const messages = {
    "auth/email-already-in-use": "An account with this email already exists. Please log in instead.",
    "auth/invalid-email": "Please enter a valid email address.",
    "auth/weak-password": "Password must be at least 6 characters long.",
    "auth/user-not-found": "No account found with this email address.",
    "auth/wrong-password": "Incorrect password. Please try again.",
    "auth/invalid-credential": "Invalid email or password. Please check your credentials.",
    "auth/too-many-requests": "Too many failed attempts. Please wait a moment and try again.",
    "auth/network-request-failed": "Network error. Please check your internet connection."
  };
  return messages[code] || error?.message || "Authentication failed. Please try again.";
}

/**
 * Fetches the user's role & profile document from `users/{uid}`.
 */
export async function fetchUserProfile(uid) {
  const userDocRef = doc(db, "users", uid);
  const snapshot = await getDoc(userDocRef);
  if (!snapshot.exists()) return null;
  return snapshot.data();
}

/**
 * Registers a new user in Firebase Auth and creates their `users/{uid}` profile
 * document in Cloud Firestore, then redirects to their role dashboard.
 */
export async function registerUser({ name, email, phone, password, role }) {
  if (!ROLE_DASHBOARDS[role]) {
    throw new Error("Please select a valid role (Owner, Mechanic, or Admin).");
  }

  isAuthTransactionActive = true;
  try {
    // 1. Create Firebase Authentication user account
    const userCredential = await createUserWithEmailAndPassword(auth, email, password);
    const { user } = userCredential;

    // 2. Store displayName in Firebase Auth profile for convenience
    await updateProfile(user, { displayName: name });

    // 3. Persist full user metadata and RBAC role in Firestore `users/{uid}`
    await setDoc(doc(db, "users", user.uid), {
      uid: user.uid,
      name: name.trim(),
      email: email.trim().toLowerCase(),
      phone: phone.trim(),
      role,
      createdAt: serverTimestamp()
    });

    window.location.replace(ROLE_DASHBOARDS[role]);
  } finally {
    isAuthTransactionActive = false;
  }
}

/**
 * Logs in an existing user and redirects them to their role-specific dashboard.
 */
export async function loginUser(email, password) {
  isAuthTransactionActive = true;
  try {
    const userCredential = await signInWithEmailAndPassword(auth, email, password);
    const profile = await fetchUserProfile(userCredential.user.uid);

    if (!profile || !ROLE_DASHBOARDS[profile.role]) {
      await signOut(auth);
      throw new Error("User profile or role not found in Firestore. Please contact the administrator.");
    }

    window.location.replace(ROLE_DASHBOARDS[profile.role]);
  } finally {
    isAuthTransactionActive = false;
  }
}

/**
 * Signs out the currently authenticated user and returns to the landing page.
 */
export async function logoutUser() {
  await signOut(auth);
  window.location.replace("index.html");
}

/**
 * Initializes landing page authentication UI (`index.html`):
 * - Displays setup banner if firebaseConfig still has placeholder values
 * - Automatically redirects already signed-in users to their role dashboard
 * - Binds Login and Registration form submit handlers
 */
export function initLandingPageAuth() {
  const configAlert = document.getElementById("firebase-config-alert");
  if (configAlert && !isFirebaseConfigured()) {
    configAlert.classList.remove("d-none");
  }

  // Listen to Firebase Auth session state for automatic role-based redirect
  onAuthStateChanged(auth, async (user) => {
    if (!user || isAuthTransactionActive) return;

    try {
      const profile = await fetchUserProfile(user.uid);
      if (profile && ROLE_DASHBOARDS[profile.role]) {
        window.location.replace(ROLE_DASHBOARDS[profile.role]);
      }
    } catch (err) {
      console.error("Session check error:", err);
    }
  });

  const loginForm = document.getElementById("login-form");
  const registerForm = document.getElementById("register-form");
  const authErrorBox = document.getElementById("auth-error-alert");

  const showAuthError = (msg) => {
    if (!authErrorBox) return;
    authErrorBox.textContent = msg;
    authErrorBox.classList.remove("d-none");
  };

  const clearAuthError = () => {
    if (!authErrorBox) return;
    authErrorBox.textContent = "";
    authErrorBox.classList.add("d-none");
  };

  // Clear error when switching between Login and Register tabs
  document.querySelectorAll('[data-bs-toggle="tab"]').forEach((tabBtn) => {
    tabBtn.addEventListener("shown.bs.tab", clearAuthError);
  });

  if (loginForm) {
    loginForm.addEventListener("submit", async (e) => {
      e.preventDefault();
      clearAuthError();

      if (!isFirebaseConfigured()) {
        showAuthError("Please update js/firebase-config.js with your Firebase project credentials first.");
        return;
      }

      const email = document.getElementById("login-email").value.trim();
      const password = document.getElementById("login-password").value;
      const submitBtn = document.getElementById("login-submit-btn");

      submitBtn.disabled = true;
      submitBtn.innerHTML = '<span class="spinner-border spinner-border-sm me-2"></span>Signing in...';

      try {
        await loginUser(email, password);
      } catch (err) {
        showAuthError(formatAuthError(err));
        submitBtn.disabled = false;
        submitBtn.innerHTML = '<i class="bi bi-box-arrow-in-right me-1"></i> Sign In';
      }
    });
  }

  if (registerForm) {
    registerForm.addEventListener("submit", async (e) => {
      e.preventDefault();
      clearAuthError();

      if (!isFirebaseConfigured()) {
        showAuthError("Please update js/firebase-config.js with your Firebase project credentials first.");
        return;
      }

      const name = document.getElementById("reg-name").value.trim();
      const email = document.getElementById("reg-email").value.trim();
      const phone = document.getElementById("reg-phone").value.trim();
      const password = document.getElementById("reg-password").value;
      const role = document.getElementById("reg-role").value;
      const submitBtn = document.getElementById("register-submit-btn");

      if (password.length < 6) {
        showAuthError("Password must be at least 6 characters long.");
        return;
      }

      submitBtn.disabled = true;
      submitBtn.innerHTML = '<span class="spinner-border spinner-border-sm me-2"></span>Creating account...';

      try {
        await registerUser({ name, email, phone, password, role });
      } catch (err) {
        showAuthError(formatAuthError(err));
        submitBtn.disabled = false;
        submitBtn.innerHTML = '<i class="bi bi-person-plus me-1"></i> Create Account';
      }
    });
  }
}

/**
 * Route guard for dashboard pages (`owner-dashboard.html`, `mechanic-dashboard.html`,
 * `admin-dashboard.html`). Ensures:
 * 1. A user is authenticated (otherwise redirects to index.html)
 * 2. Their Firestore role matches `expectedRole` (otherwise redirects to their own dashboard)
 * 3. Navbar user badge & logout button are wired up cleanly
 *
 * Returns a Promise resolving to `{ user, userProfile }`.
 */
export function protectDashboardPage(expectedRole) {
  return new Promise((resolve, reject) => {
    if (!isFirebaseConfigured()) {
      window.location.replace("index.html");
      reject(new Error("Firebase is not configured."));
      return;
    }

    const unsubscribe = onAuthStateChanged(auth, async (user) => {
      if (!user) {
        unsubscribe();
        window.location.replace("index.html");
        return;
      }

      try {
        const userProfile = await fetchUserProfile(user.uid);
        if (!userProfile || !ROLE_DASHBOARDS[userProfile.role]) {
          unsubscribe();
          await signOut(auth);
          window.location.replace("index.html");
          return;
        }

        // Enforce strict Role-Based Access Control (RBAC)
        if (userProfile.role !== expectedRole) {
          unsubscribe();
          window.location.replace(ROLE_DASHBOARDS[userProfile.role]);
          return;
        }

        // Populate navbar identity
        const nameEl = document.getElementById("nav-user-name");
        const emailEl = document.getElementById("nav-user-email");
        const roleBadgeEl = document.getElementById("nav-user-role");
        if (nameEl) nameEl.textContent = userProfile.name || "User";
        if (emailEl) emailEl.textContent = userProfile.email || user.email || "";
        if (roleBadgeEl) {
          const roleLabels = {
            owner: "Vehicle Owner",
            mechanic: "Service Mechanic",
            admin: "Station Admin"
          };
          roleBadgeEl.innerHTML = `<i class="bi bi-shield-check me-1"></i>${escapeHtml(
            roleLabels[userProfile.role] || userProfile.role
          )}`;
        }

        // Wire logout button
        const logoutBtn = document.getElementById("logout-btn");
        if (logoutBtn) {
          logoutBtn.addEventListener("click", async () => {
            logoutBtn.disabled = true;
            try {
              await logoutUser();
            } catch (err) {
              showToast("Logout failed: " + err.message, "danger");
              logoutBtn.disabled = false;
            }
          });
        }

        // Reveal protected dashboard UI
        const overlay = document.getElementById("auth-loading-overlay");
        if (overlay) overlay.classList.add("d-none");

        // Keep auth guard active only once on load; also watch for external sign-outs
        unsubscribe();
        onAuthStateChanged(auth, (current) => {
          if (!current) window.location.replace("index.html");
        });

        resolve({ user, userProfile });
      } catch (err) {
        console.error("RBAC verification failed:", err);
        unsubscribe();
        window.location.replace("index.html");
        reject(err);
      }
    });
  });
}
