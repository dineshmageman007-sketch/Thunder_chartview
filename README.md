# ChartView Android (APK Build via GitHub Actions)

Full local TradingView-style terminal ported to Android using **Chaquopy (Python 3.11)** + **Hardware-Accelerated WebView** + **Touch/Pinch Canvas Engine** + **Native Android Notifications & Haptics**.

## Push to GitHub via `cmd`

1. Extract `ChartView-Android.zip` so you have the `ChartView-Android` folder.
2. Open **Command Prompt (`cmd`)** inside `ChartView-Android`:
   ```cmd
   cd ChartView-Android
   git init
   git branch -M main
   git add .
   git commit -m "Initial ChartView Android APK repository"
   git remote add origin https://github.com/dineshmageman007-sketch/ChartView-Android.git
   git push -u origin main
   ```
3. Go to your GitHub repository → **Actions** tab → **Build ChartView Android APK** → download **`ChartView-debug-apk`** once the workflow completes.
