# AutoCare Ops — Vehicle Service & Maintenance Management System

A responsive, multi-page web application built with **HTML5**, **CSS3**, **Bootstrap 5 (CDN)**, **Vanilla JavaScript (ES6 Modules)**, and **Firebase Web SDK v10+ (Modular SDK via CDN)**. Runs directly via **VS Code Live Server** on the **Firebase Spark (Free) Plan** with zero Node.js build tools.

## Folder Structure

```text
├── index.html                  # Landing page + Login & Registration tabs with role selection
├── owner-dashboard.html        # Vehicle Owner dashboard
├── mechanic-dashboard.html     # Service Staff / Mechanic dashboard
├── admin-dashboard.html        # Admin / Service Station Manager dashboard
├── firestore.rules             # Role-Based Access Control Firestore security rules
├── css/
│   └── style.css               # White & slate minimalist UI + print receipt stylesheet
└── js/
    ├── firebase-config.js      # Modular Firebase v10.14.1 initialization (auth, db)
    ├── utils.js                # Shared helpers (INR formatting, +5000km/+6m reminders, receipts)
    ├── auth.js                 # Sign up, login, logout, session listener & RBAC route guard
    ├── owner.js                # Vehicle registration, booking, live tracker, receipts
    ├── mechanic.js             # Assigned jobs, sequential status validation, maintenance logs
    └── admin.js                # KPIs, mechanic assignment, INR invoicing, demo data seeder
```

## Quick Setup (Firebase Spark Plan)

1. Go to [Firebase Console](https://console.firebase.google.com/) and create a new project (Spark plan).
2. Under **Build → Authentication → Sign-in method**, enable **Email/Password**.
3. Under **Build → Firestore Database**, create a Cloud Firestore database.
4. Copy the rules from `firestore.rules` into **Firestore Database → Rules** and publish.
5. Under **Project Settings → Your apps → Web App**, copy your `firebaseConfig` object and paste it into `js/firebase-config.js`.
6. Open the folder in VS Code and launch `index.html` using **Live Server** (required because ES6 `type="module"` scripts must be served over `http://` rather than `file://`).
