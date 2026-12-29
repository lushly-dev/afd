# Hello workspace sign-off in Chromium

Tested on 48123be04ba82f955f8dcf517aa025f8955e8b18 with synthetic data. Does the message make it clear how to correct a long sign-off?

1. Focus the default sign-off in Settings → Hello → General.
2. Type 40 characters ending in 👋. The last character remains intact.
3. Add an exclamation point and press Tab. The form retains the entry and shows the limit.
4. Remove the extra character and press Tab. The form confirms the save and the test reads back all 40 characters through setting-get.
