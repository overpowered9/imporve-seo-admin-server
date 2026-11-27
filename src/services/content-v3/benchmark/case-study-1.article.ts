/**
 * The benchmark article of "Case study 1: yoga studio, Santa Fe" (adopted 23 Nov 2026), as the
 * Writer would hand it over: HTML with data-iseo sections and the [S#] source tokens still in place
 * (the case study shows it after finishing, with "(source)" links; the tokens here are the
 * case study's facts_used, placed after each sourced claim). Headings are at h2/h3 as on the site.
 *
 * Uses: the validator and the benchmark checks must pass Nathan's own article (a self-test of the
 * checks and their thresholds), and the Repair probes plant one failure each into a copy of it.
 */
export const CASE_STUDY_1_ARTICLE_HTML = [
  `<p>Before a first beginner yoga class, the worry I hear most at Casa Luz Yoga in Santa Fe is that everyone else will be bendy and they'll be the stiff one. It's an understandable worry, and it usually fades once you see that nobody in the room is grading anyone. It helps to know what you're walking into, so here's what to expect at your first beginner yoga class, and what to sort out before you go.</p>`,
  `<h2 data-iseo="quick-answer">A first beginner yoga class should be slow, with room to rest</h2>`,
  `<p>A first beginner yoga class should be slow and easy on you: some breathing, simple poses, rest at the end, and no headstands. Wear something comfortable, bring water, and give yourself a few weeks to get used to Santa Fe's altitude. At my studio, mats are provided and nobody is watching you, honestly.</p>`,
  `<h2 data-iseo="body">What happens in a beginner yoga class in Santa Fe</h2>`,
  `<p>Yoga began as a spiritual practice rooted in Indian philosophy, and today it's usually taught as meditative movement, with poses, breathing and stillness together [S21]. That's why a beginner class tends to feel less like a workout and more like slowing down. It often opens with breathing exercises and ends with savasana, a final rest [S17]. Hatha holds each pose a little longer [S11], and restorative and yin classes are less intense than fast-paced ones, so look for classes labeled beginner, gentle or foundational [S20].</p>`,
  `<p>My classes follow that shape. They're capped at 12 people, and my four-week beginner series starts with a 20-minute one-on-one with me before your first class. You start lying down, just breathing for a few minutes, then move through slow standing poses and sun salutes, and the last 10 minutes are savasana, which is basically lying there.</p>`,
  `<p>What a beginner class shouldn't include: headstands, shoulder stands, the lotus position and forceful breathing are on the list of things beginners should leave for later [S3]. If a class you try includes them, sit that part out. You can also say no to hands-on adjustments [S18].</p>`,
  `<p>My advice for that first class: don't try to keep up with the person next to you. Go at your own pace. Comparing yourself tends to make a first class feel harder than the poses do.</p>`,
  `<h2 data-iseo="body">What to bring and wear to your first yoga class</h2>`,
  `<p>It's easy to overthink what to wear, and it matters less than it seems. Most classes have no dress code, and stretchy clothes you can move in are fine [S15]. Yoga tends to turn your attention inward, to your breath and how your body feels, so comfortable matters more than how it looks.</p>`,
  `<p>On a first visit you probably don't need to bring anything but water, and many studios rent mats [S16]. Shoes come off before you go into the practice room [S19].</p>`,
  `<p>At my studio, you don't need to buy anything first.</p>`,
  `<ul><li>Mats, blocks and straps are provided.</li><li>Skip anything too baggy: it falls over your face in down dog.</li><li>Come 10 minutes early and I'll set you up, so you're not guessing where to put your mat or when to come in.</li><li>The studio is near the Railyard, and parking is free in the lot behind it on weekends. On weekdays it's street parking.</li></ul>`,
  `<h2 data-iseo="body">How Santa Fe's high altitude affects new yoga students</h2>`,
  `<p>Santa Fe sits at about 7,198 feet [S10], and the thinner air usually takes some getting used to. I see it in class: people who just moved here often get winded in sun salutes for the first couple of weeks. I tell them it's not fitness, it's the air, so rest in child's pose whenever you need to, and drink water.</p>`,
  `<h2 data-iseo="body">How to tell a yoga teacher suits a beginner</h2>`,
  `<p>It's worth learning yoga with a qualified teacher [S5], and it's fair to ask any studio how long its teachers have taught and what training they have. For me, that's teaching since 2011 and a 500-hour registration with Yoga Alliance.</p>`,
  `<p>A good start also depends on what you tell the teacher. Say you're new, mention any injuries or limits, and skip or adapt any pose that hurts [S14]; that's part of what a beginner class is for. If you're pregnant, an older adult or living with a health condition, check with your health care provider before you start [S6].</p>`,
  `<h2 data-iseo="faq">Common questions from first-time students</h2>`,
  `<h3>Do I need to bring my own mat?</h3><p>Usually not: many studios rent mats [S16]. Mats, blocks and straps are provided at my studio.</p>`,
  `<h3>How many times a week should a beginner do yoga?</h3><p>A little often beats a lot now and then: even 10 minutes a day is better than one session every few weeks [S12]. For classes, I suggest twice a week if you can; once is fine, but you kind of start over each time. Twice and it sticks.</p>`,
  `<h3>Is hot yoga OK for beginners?</h3><p>Heated classes carry extra risk of overheating and dehydration [S4]. None of my classes are heated.</p>`,
  `<h2 data-iseo="closing">Start with a beginner series at Casa Luz Yoga</h2>`,
  `<p>If a slow pace and a small group sound right, the beginner series is four weeks, one class a week, for $96. A single drop-in class is $20. Either way, a first class is mostly about showing up and seeing how it feels. <a href="https://example.com/beginners">Book a beginner series</a></p>`,
].join('\n');
