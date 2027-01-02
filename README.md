# Violet editor in Chromium

These stills use an example tree, simulated file errors and a delayed preview on 02d51f5f2.

1. Start with before.png. Import-pending.png and Export-pending.png show both buttons disabled while the named command waits. The tests count one command per action.
2. Import-error.png and Export-error.png show the error replacing the previous export result. retry.png shows a successful export after the simulated import error.
3. Compare staged.png with cancel-pending.png while the preview waits. The controls disable. after-Cancel.png and after-Apply.png show the outcome once the preview returns. The regression cases also invoke the second handler directly while Cancel waits and check the final count and empty error.
