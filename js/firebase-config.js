/**
 * js/firebase-config.js
 * ---------------------------------------------------------------------------
 * Modular Firebase Web SDK v10+ Initialization (ES6 Module via Google CDN)
 * Runs directly in a browser / VS Code Live Server without Node.js build tools.
 *
 * SETUP INSTRUCTIONS:
 * 1. Open Firebase Console (https://console.firebase.google.com/) -> Spark Plan.
 * 2. Create a Project -> Register a Web App -> Copy your firebaseConfig object.
 * 3. Replace the placeholder values inside `firebaseConfig` below.
 * 4. Enable Email/Password Authentication and Cloud Firestore in the console.
 */

import { initializeApp } from "https://www.gstatic.com/firebasejs/10.14.1/firebase-app.js";
import { getAuth } from "https://www.gstatic.com/firebasejs/10.14.1/firebase-auth.js";
import { getFirestore } from "https://www.gstatic.com/firebasejs/10.14.1/firebase-firestore.js";

const firebaseConfig = {
  apiKey: "AIzaSyD9BZRC8UQjIhNSCtivCOD-xrmjK7zT1GU",
  authDomain: "vehicle-service-maintena-82cd5.firebaseapp.com",
  projectId: "vehicle-service-maintena-82cd5",
  storageBucket: "vehicle-service-maintena-82cd5.firebasestorage.app",
  messagingSenderId: "689438176556",
  appId: "1:689438176556:web:91dc380d90065fca832889"
};

/**
 * Checks whether the developer has replaced the placeholder Firebase credentials.
 * Used by the UI to display a friendly setup reminder if unconfigured.
 */
export function isFirebaseConfigured() {
  return (
    firebaseConfig.apiKey &&
    firebaseConfig.apiKey !== "YOUR_API_KEY" &&
    firebaseConfig.projectId !== "YOUR_PROJECT_ID"
  );
}

// Initialize the core Firebase App instance using the Modular SDK
const app = initializeApp(firebaseConfig);

// Initialize Firebase Authentication and export for auth.js & dashboards
export const auth = getAuth(app);

// Initialize Cloud Firestore database and export for CRUD & real-time listeners
export const db = getFirestore(app);

export default app;