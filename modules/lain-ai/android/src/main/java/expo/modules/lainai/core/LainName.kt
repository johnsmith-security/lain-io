package expo.modules.lainai.core

/**
 * Speech recognizers don't know "Lain" and write what they hear: Lane, Elaine, Layne… This puts her
 * name back in transcripts before anything else sees them (the Lain tab and the assistant panel).
 *
 * Names that only ever mean her are always replaced. "Lane" is also an English word ("bus lane",
 * "memory lane"), so it is replaced only where it is clearly a name: when she's addressed ("Lane,",
 * "hey Lane", at the start or end of what was said), or as "Lane IO".
 */
object LainName {
  /** Words the recognizer is nudged toward (Android 13+). */
  val BIASING = arrayListOf("Lain", "Lain IO", "hey Lain", "the Wired")

  private val ALWAYS = Regex("""\b(elaine|elain|elane|laine|layne|lainey|laney)\b""", RegexOption.IGNORE_CASE)
  private val NAME_IO = Regex("""\blane\s*(io|i/o|i\.o\.|eye o)\b""", RegexOption.IGNORE_CASE)
  private val GREETING = Regex("""\b(hey|hi|hello|ok|okay|thanks|thank you|bye|goodnight|good night|good morning|morning|yo|dear|oh)\s+lane\b""", RegexOption.IGNORE_CASE)
  private val START = Regex("""^(\s*)lane\b(?=\s*[,.!?]|\s+(can|could|would|will|please|what|what's|whats|when|where|who|why|how|is|are|do|did|set|remind|tell|post|send|wake|add|remember|forget|catch|brief|i)\b|\s*$)""", RegexOption.IGNORE_CASE)
  private val END = Regex("""([,.!?]\s*|\b(you|thanks|thank you|please|night|morning)\s*,?\s+)lane(\s*[.!?]*\s*)$""", RegexOption.IGNORE_CASE)

  fun fix(text: String): String {
    var s = ALWAYS.replace(text, "Lain")
    s = NAME_IO.replace(s) { "Lain IO" }
    s = GREETING.replace(s) { "${it.groupValues[1]} Lain" }
    s = START.replace(s) { "${it.groupValues[1]}Lain" }
    s = END.replace(s) { "${it.groupValues[1]}Lain${it.groupValues[3]}" }
    return s
  }
}
