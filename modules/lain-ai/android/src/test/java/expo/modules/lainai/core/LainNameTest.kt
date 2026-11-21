package expo.modules.lainai.core

import org.junit.Assert.assertEquals
import org.junit.Test

class LainNameTest {
  private fun check(heard: String, want: String) = assertEquals(heard, want, LainName.fix(heard))

  @Test fun herNameIsFixed() {
    check("Hello Lane", "Hello Lain")
    check("hey lane set a timer for 5 minutes", "hey Lain set a timer for 5 minutes")
    check("Elaine what time is it", "Lain what time is it")
    check("Lane, remind me to call mum", "Lain, remind me to call mum")
    check("lane what's on today", "Lain what's on today")
    check("Lane", "Lain")
    check("thank you Lane", "thank you Lain")
    check("good night, Lane.", "good night, Lain.")
    check("post hello from Layne", "post hello from Lain")
    check("open Lane IO", "open Lain IO")
    check("I love you Laine", "I love you Lain")
  }

  @Test fun theWordLaneStays() {
    check("I'm stuck in the bus lane", "I'm stuck in the bus lane")
    check("a walk down memory lane", "a walk down memory lane")
    check("remind me to change lane at the exit", "remind me to change lane at the exit")
    check("message @bob I'm in the left lane", "message @bob I'm in the left lane")
  }
}
