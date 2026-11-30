// Web and desktop twin of headless.ts. The panel over other apps and Android's periodic inbox check
// run as React Native headless tasks, which react-native-web doesn't have (AppRegistry has no
// registerHeadlessTask there, so calling it stops the app before its first screen). The desktop
// runs these jobs through lain-server instead.
export function startHeadlessBrain() {}
