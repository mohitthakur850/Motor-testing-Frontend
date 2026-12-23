# Vending Motor Testing — Vercel frontend

This is the complete React + Vite frontend. It connects only to the backend
running on the **same operator laptop**, at http://127.0.0.1:8000.

## GitHub and Vercel

1. Extract this archive. Upload the contents of the frontend folder into a
   private GitHub repository (not the ZIP itself). Include the src folder.
   Do not upload node_modules, dist, backend, machine logs or credentials.
2. Import that repository in Vercel. Choose Vite, build command
   `npm run build`, output directory `dist`, install command `npm ci`.
   If you uploaded the contents at the repo root, use `./` as root directory.
   If you uploaded a nested frontend folder, choose `frontend` instead.
3. Deploy. Copy your stable production HTTPS URL (not a temporary preview)
   into the local backend's frontend_origin.txt, replacing the commented
   example, before starting the backend.
4. The backend must run manually on each operator's laptop, bound only
   to 127.0.0.1:8000. Never expose backend or ADB to the Internet.
5. Open the deployed frontend directly in Chrome/Edge. Enter the approved
   machine IP and the temporary backend access key displayed in the local
   Python terminal. Confirm the authorized on-site device and click
   Save & Connect. Allow browser loopback/local network access if requested.

The frontend source/bundle is not a secret (even if the GitHub repository
is private). Only publish code you are authorized to host. Never embed
access keys, logs, machine IPs or confidential information in this project.
Use a hosting plan that permits your intended usage.

## Optional local development

Run `npm ci`, then `npm run dev -- --host 127.0.0.1`.
The same local backend is required. This is also a fallback if browser
local-network permissions block the hosted frontend.
