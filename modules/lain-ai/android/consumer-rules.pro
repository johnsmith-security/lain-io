# sherpa-onnx looks up its config classes and fields from native code by name.
-keep class com.k2fsa.sherpa.onnx.** { *; }

# LiteRT-LM (Gemma): its JNI layer creates and reads these classes by name. Renaming them under R8
# breaks model loading in release builds only.
-keep class com.google.ai.edge.litertlm.** { *; }

# Lain AI module: sherpa-onnx calls back into the TTS sentence callback by method name
# (invoke([F)Ljava/lang/Integer;), and Expo reaches module/record classes by reflection.
# Keep the module intact so release builds behave exactly like debug builds.
-keep class expo.modules.lainai.** { *; }
