module.exports = {
  dependencies: {
    expo: {
      platforms: {
        android: {
          packageImportPath: 'import expo.modules.ExpoModulesPackage;',
          packageInstance: 'new ExpoModulesPackage()',
        },
      },
    },
    // Android push via Aliyun EMAS (#2234). iOS keeps APNs through
    // expo-notifications; linking the pod would also need Aliyun's private
    // CocoaPods spec repo. The JS side only loads it on Android
    // (src/features/notifications/android-push.ts).
    'aliyun-react-native-push': {
      platforms: {
        ios: null,
      },
    },
  },
};
