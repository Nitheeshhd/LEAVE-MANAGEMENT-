# LeavePulse — Leave Approval & Analytics Dashboard

LeavePulse is a full-stack leave management app for organizations. Employees can
request and track leave, HR teams can review requests for their department, and
managers can monitor and approve requests across the organization.

**Live app:** [leave-management-oxvv.onrender.com](https://leave-management-oxvv.onrender.com/)

## Features

- Employee, HR, and manager dashboards with role-based visibility.
- Company and department data isolation.
- Dual approval: both HR and a manager must approve a request.
- Full-day and half-day requests, weekend and holiday exclusion, and leave
  balance calculations.
- Department overlap warnings and urgent-request indicators.
- In-app notifications, email notifications, and approver reminders.
- Company SMTP settings, with encrypted SMTP passwords.
- Holiday and weekend policy management, payroll/LOP summaries, audit logs, and
  company-scoped CSV and JSON exports.
- Responsive single-page UI with custom SVG charts and dark dropdowns.

## Technology

- Node.js HTTP server (Node.js 22.5 or later; Node.js 24 recommended).
- SQLite via built-in `node:sqlite` by default, or PostgreSQL via `pg`.
- Nodemailer for SMTP and test email delivery.
- Browser-native HTML, CSS, and JavaScript frontend.

## Get started

Install Node.js 22.5 or later, then from the project directory:

```sh
npm ci
```

Create a local environment file:

```sh
cp .env.example .env
```

On Windows PowerShell, use:

```powershell
Copy-Item .env.example .env
```

Set strong, private values for `AUTH_SECRET` and `MAIL_ENCRYPTION_KEY` in
`.env`. Generate a 64-character hexadecimal value with:

```sh
node -e "console.log(require('node:crypto').randomBytes(32).toString('hex'))"
```

Use a different generated value for each secret. Keep `.env` private; it is
ignored by Git. Start the server:

```sh
npm start
```

Open [http://localhost:3000](http://localhost:3000). For development with
automatic restarts:

```sh
npm run dev
```

## Configuration

| Variable | Purpose |
| --- | --- |
| `PORT` | HTTP port; defaults to `3000`. |
| `HOST` | Bind address; defaults to `0.0.0.0`. |
| `NODE_ENV` | Set to `production` for deployment; demo data is not seeded in production. |
| `APP_BASE_URL` | Public application URL, used when composing links in email. |
| `AUTH_SECRET` | HMAC signing secret for session tokens. |
| `MAIL_ENCRYPTION_KEY` | Key material used to derive the AES-256-GCM key for saved SMTP credentials. |
| `DATABASE_URL` | PostgreSQL connection URL. Leave empty to use SQLite. |
| `PG_SSL` | Set to `true` to use PostgreSQL TLS with certificate verification; set to `false` only for a trusted local database. |
| `DB_PATH` | Optional SQLite database path; the default is `data/leavepulse.db`. |
| `SKIP_SEED` | Set to `1` to disable demo data seeding. |
| `SMTP_PROVIDER`, `SMTP_HOST`, `SMTP_PORT`, `SMTP_SECURE`, `SMTP_USER`, `SMTP_PASS`, `SMTP_FROM`, `SMTP_FROM_NAME` | Optional server-wide SMTP configuration. Company mail can also be configured in the app. |

### Database

With `DATABASE_URL` unset, LeavePulse creates a SQLite database at
`data/leavepulse.db` and enables WAL mode. When `DATABASE_URL` is set, the app
uses PostgreSQL and initializes its tables on startup. PostgreSQL is recommended
for hosted production deployments. For Neon, use the provider's PostgreSQL URL
with TLS enabled.

Demo data is created for local development unless `NODE_ENV=production` or
`SKIP_SEED=1`. Do not use demo-seeded data as a production initialization
strategy.

### Email

Users with the appropriate role can configure a company's mail connection in
the app, including Gmail, Outlook, custom SMTP, or an Ethereal test inbox.
Server-wide SMTP settings can be supplied through the `SMTP_*` variables.
Without a configured mail server, email delivery is unavailable; in-app
notifications remain available.

## Roles and workflow

- **Employee:** Apply for leave, withdraw eligible requests, see personal
  balances and request history, and view the department leave calendar.
- **HR:** Review requests for their own department, view department balances
  and analytics, add employees to that department, and manage their own leaves.
- **Manager:** Review requests across departments, see organization-wide
  analytics and balances, and add HR or employees to departments.

Approvals remain pending until both HR and a manager approve. A rejection or
ignored request rejects the leave immediately. Leave duration can exclude
weekends and company holidays; single-day first-half and second-half requests
count as 0.5 days.

## API overview

The native HTTP server serves the frontend and JSON API from one origin. Main
routes include:

| Method | Route | Description |
| --- | --- | --- |
| `GET` | `/api/health` | Health and active database engine. |
| `POST` | `/api/auth/signup` | Create an account and join or create a company workspace. |
| `POST` | `/api/auth/login` | Sign in. |
| `POST` | `/api/auth/forgot-password` | Request an email verification code. |
| `POST` | `/api/auth/reset-password` | Reset a password using a valid code. |
| `GET` | `/api/dashboard` | Role-scoped dashboard, analytics, notifications, and leave data. |
| `POST` | `/api/leaves` | Submit a leave request. |
| `POST` | `/api/leaves/:id/decision` | Approve or reject a request, subject to role and scope. |
| `POST` | `/api/leaves/:id/cancel` | Withdraw an eligible request. |
| `POST` | `/api/leaves/send-reminders` | Send reminders for pending approvals. |
| `POST` | `/api/leaves/check-ignored` | Reject overdue pending requests. |
| `POST` | `/api/team/members` | Add a team member within the caller's permitted scope. |
| `GET`, `POST` | `/api/holidays` | List or add company holidays. |
| `GET` | `/api/company/audit` | View scoped audit, payroll, and holiday information. |
| `GET` | `/api/company/export?format=json` | Export a scoped JSON backup; use `format=csv` for leaves CSV. |

Authenticated routes accept the `lp_token` HTTP-only cookie. Authorization and
company/department scoping are enforced by the server; clients should not treat
UI visibility as an authorization boundary.

## Tests

Run the workflow test suite with:

```sh
npm test
```

The tests cover company isolation, department scoping, leave calculation,
overlaps, approval and rejection flows, notifications, mail credential
encryption, reminders, withdrawal, and exports.

## Docker

Build and run the included Node 24 slim image:

```sh
docker build -t leavepulse .
docker run --rm -p 3000:3000 \
  -e NODE_ENV=production \
  -e PORT=3000 \
  -e HOST=0.0.0.0 \
  -e DATABASE_URL="$DATABASE_URL" \
  -e PG_SSL=true \
  -e AUTH_SECRET="$AUTH_SECRET" \
  -e MAIL_ENCRYPTION_KEY="$MAIL_ENCRYPTION_KEY" \
  -e APP_BASE_URL="https://your-public-domain.example" \
  -e SKIP_SEED=1 \
  leavepulse
```

Supply secrets through your deployment platform's secret/environment settings,
not in the Docker image or source control. For Render, Railway, Fly.io, or
another hosted platform, set `NODE_ENV=production`, `APP_BASE_URL` to the
public HTTPS URL, and `SKIP_SEED=1`; configure `DATABASE_URL`, `AUTH_SECRET`,
and `MAIL_ENCRYPTION_KEY` as secrets. Use a persistent PostgreSQL service for
production rather than ephemeral container storage.

Keep `MAIL_ENCRYPTION_KEY` stable: changing it makes previously stored SMTP
passwords unreadable. If a database password or application secret has been
shared, rotate it and update the deployment environment.
