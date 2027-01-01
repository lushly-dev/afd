# Mail draft conflicts in Chromium

Both sequences use the Mail element at 940 × 768 and a scripted client with synthetic mail.
Each starts with local writing and a file. A simulated second tab changes the subject
before Remove. The test checks the visible warning and the revision submitted on Save.

1. Writing shows the local body.
2. Warning shows the refused removal and the consequence of saving or sending.
3. Saved follows Save draft at revision 3. The conflict warning clears.
4. Removed shows ordinary removal after fresh typing. The writing stays.
5. Retried branches from step 2. Remove succeeds before Save. The warning remains
   beside the actions and the subsequent save uses revision 4.

No mail was sent.
