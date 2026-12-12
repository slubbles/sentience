import { BrowserHands } from "../src/hands/browser.js"

const hands = new BrowserHands({ headless: true })
try {
  console.log(await hands.openUrl("https://www.youtube.com"))
  console.log(await hands.click('input[name="search_query"]'))
  console.log(await hands.type("lo-fi beats"))
  console.log(await hands.press("Enter"))
  await new Promise((resolve) => setTimeout(resolve, 3000))
  console.log(await hands.state())
  const shot = await hands.screenshot()
  console.log(`screenshot ${shot.length} bytes`)
} finally {
  await hands.close()
}
