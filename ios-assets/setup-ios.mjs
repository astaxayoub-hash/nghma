#!/usr/bin/env node
/**
 * Génère et configure le projet Xcode iOS (Capacitor) pour Nghma v2.0 :
 * - Icône 1024x1024 sans canal alpha + Splash sombre
 * - UIBackgroundModes (audio) + UIUserInterfaceStyle (Dark) dans Info.plist
 * - AVAudioSession (.playback) + reprise après interruption + BackgroundTask dans AppDelegate.swift
 */
import { execSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, "..");
const IOS_DIR = path.join(ROOT, "ios");
const APP_DIR = path.join(IOS_DIR, "App", "App");

process.chdir(ROOT);

if (!fs.existsSync(IOS_DIR)) {
  console.log("→ Génération du projet Xcode iOS via Capacitor...");
  execSync("npx cap add ios", { stdio: "inherit" });
}

// 1. Info.plist : UIBackgroundModes (audio) + UIUserInterfaceStyle (Dark)
const plistPath = path.join(APP_DIR, "Info.plist");
let plist = fs.readFileSync(plistPath, "utf8");
if (!plist.includes("<key>UIBackgroundModes</key>")) {
  plist = plist.replace(
    "</dict>\n</plist>",
    `\t<key>UIUserInterfaceStyle</key>\n\t<string>Dark</string>\n\t<key>UIBackgroundModes</key>\n\t<array>\n\t\t<string>audio</string>\n\t</array>\n</dict>\n</plist>`
  );
  fs.writeFileSync(plistPath, plist, "utf8");
  console.log("✔ Info.plist configuré (Background Audio + Dark Mode)");
}

// 2. AppDelegate.swift : AVAudioSession (.playback) + Interruption Recovery + BackgroundTask
const appDelegatePath = path.join(APP_DIR, "AppDelegate.swift");
const appDelegateCode = `import UIKit
import AVFoundation
import Capacitor

@UIApplicationMain
class AppDelegate: UIResponder, UIApplicationDelegate {

    var window: UIWindow?
    private var bgTask: UIBackgroundTaskIdentifier = .invalid

    func application(_ application: UIApplication, didFinishLaunchingWithOptions launchOptions: [UIApplication.LaunchOptionsKey: Any]?) -> Bool {
        configureAudioSession()
        application.beginReceivingRemoteControlEvents()
        NotificationCenter.default.addObserver(
            self,
            selector: #selector(handleAudioInterruption(_:)),
            name: AVAudioSession.interruptionNotification,
            object: AVAudioSession.sharedInstance()
        )
        return true
    }

    private func configureAudioSession() {
        do {
            let session = AVAudioSession.sharedInstance()
            try session.setCategory(.playback, mode: .default, options: [])
            try session.setActive(true)
        } catch {
            print("AVAudioSession setup error: \\(error)")
        }
    }

    @objc private func handleAudioInterruption(_ notification: Notification) {
        guard let info = notification.userInfo,
              let typeVal = info[AVAudioSessionInterruptionTypeKey] as? UInt,
              let type = AVAudioSession.InterruptionType(rawValue: typeVal) else {
            return
        }
        if type == .ended {
            configureAudioSession()
        }
    }

    func applicationDidEnterBackground(_ application: UIApplication) {
        configureAudioSession()
        if bgTask != .invalid {
            application.endBackgroundTask(bgTask)
        }
        bgTask = application.beginBackgroundTask(withName: "NghmaAudioTransition") { [weak self] in
            guard let self = self else { return }
            if self.bgTask != .invalid {
                application.endBackgroundTask(self.bgTask)
                self.bgTask = .invalid
            }
        }
    }

    func applicationWillEnterForeground(_ application: UIApplication) {
        if bgTask != .invalid {
            application.endBackgroundTask(bgTask)
            bgTask = .invalid
        }
        configureAudioSession()
    }

    func application(_ application: UIApplication,
                     configurationForConnecting connectingSceneSession: UISceneSession,
                     options: UIScene.ConnectionOptions) -> UISceneConfiguration {
        let config = UISceneConfiguration(name: "Default Configuration",
                                          sessionRole: connectingSceneSession.role)
        config.delegateClass = SceneDelegate.self
        return config
    }
}
`;
fs.writeFileSync(appDelegatePath, appDelegateCode, "utf8");
console.log("✔ AppDelegate.swift configuré (AVAudioSession + Interruption Recovery)");

// 3. Icône 1024x1024 & Splash sombre
const iconSrc = path.join(__dirname, "AppIcon-512@2x.png");
const splashSrc = path.join(__dirname, "splash-2732x2732.png");
fs.copyFileSync(iconSrc, path.join(APP_DIR, "Assets.xcassets", "AppIcon.appiconset", "AppIcon-512@2x.png"));
const splashDestDir = path.join(APP_DIR, "Assets.xcassets", "Splash.imageset");
for (const name of ["splash-2732x2732.png", "splash-2732x2732-1.png", "splash-2732x2732-2.png"]) {
  fs.copyFileSync(splashSrc, path.join(splashDestDir, name));
}
console.log("✔ Icône Nghma & Splash sombre copiés");

// 4. Synchronisation finale Capacitor
execSync("npx cap sync ios", { stdio: "inherit" });
console.log("✔ Projet iOS prêt pour xcodebuild !");
