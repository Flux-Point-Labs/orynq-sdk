import type { FinderInput, FinderSpan, RestrictionFinder } from "./finder-check.js";
import { PATTERN_RATES } from "./finder-rates.js";
import { everyMatch, indexAt, isProse, sentenceView, startsOf } from "./finder-text.js";
import type { RestrictionEffect } from "./restriction-model.js";

// Prose patterns see one sentence per line. Every quantifier has an upper bound: a test parses them and refuses others.
const COUNT = "(?:\\d{1,9}|(?:a )?(?:hundred|dozen|few|couple|handful|pair)(?: of)?|an?|one|two|three|four|five|six|seven|eight|nine|ten|twelve|fifteen|twenty|thirty|forty|fifty|single|several)";
const MANY = "(?:\\d{1,9}|two|three|four|five|six|seven|eight|nine|ten|twelve|fifteen|twenty|thirty|forty|fifty|a (?:dozen|couple|few|handful)(?: of)?)";
const UNIT = "(?:min(?:ute)?s?|h(?:ou)?rs?|h|(?:business |working |calendar )?days?|nights?|weeks?|months?|quarters?|years?)";
const LENGTH = `(?:at least |another |about |the full )?(?:overnight|${COUNT}[ -]?(?:more |full |good )?${UNIT})\\b`;
const DAY = "(?:(?:mon|tues|wednes|thurs|fri|satur|sun)days?|weekends?|weekdays?|holidays?)";
const MONTH = "(?:january|february|march|april|may|june|july|august|september|october|november|december|jan|feb|mar|apr|jun|jul|aug|sept?|oct|nov|dec)";
const MOMENT = `(?:(?:the |next |this |early |late |mid-?|end of |start of |beginning of |first |coming |following |new ){0,3}(?:${DAY}|tomorrow|tonight|today|noon|midnight|morning|afternoon|evening|night|week|month|quarter|year|spring|summer|autumn|winter|sprint|\\d{4}-\\d{2}(?:-\\d{2})?|\\d{1,2}[:.]\\d{2}|\\d{1,2} ?(?:am|pm)|${COUNT} (?:o['’]?clock|in the (?:morning|afternoon|evening))|(?:(?:\\d{1,2}(?:st|nd|rd|th)?|first|second|third|tenth|fifteenth)(?: of)? )?${MONTH}|\\d{1,2}(?:st|nd|rd|th))\\b)`;
const EACH = "(?:minute|hour|day|night|week|month|quarter|year|run|batch|agent|lane|person|customer|client|recipient|supplier|site|account|team|user|contact|project|thread|session|round|cycle|sprint|shift|release|export|request|ticket|campaign|morning|afternoon|evening|sitting|lesson|class|article|piece|page|author|reviewer|member|family|student|applicant|candidate|case|issue|series|topic|conversation|exercise)";
const PER = `(?:(?:an?|per|each|every|every other|in an?|in any|within an?)[ -](?:single |given |calendar |working )?${EACH}|every ${COUNT} ${UNIT}|daily|hourly|weekly|monthly|nightly|today|this (?:week|month|run|round|sprint)|at (?:a time|once)|in (?:one|a single) (?:go|run|day|batch|sitting))\\b`;
const APPROVAL = "(?:approv(?:es?|ed|al|als|ing)|sign(?:s|ed|ing)?[ -](?:it |this |them )?offs?|go[ -]?aheads?|green[ -]?lights?|thumbs[ -]?up|permission|consent|authori[sz](?:ation|es?|ed)|confirm(?:s|ed|ation)?|clearance|blessing|okays?|oks?|ok'?d|okayed|vet(?:s|ted)|(?:second|another|two|more) (?:reviews?|reviewers?|opinions?|(?:pairs? of )?eyes|looks?)|pairs? of eyes|sanity[ -]check|review(?:s|ed|er)?|say[ -]so|says? (?:yes|so|go)|agree[sd]?|nod|countersign(?:s|ed)?|double-?check(?:s|ed)?|acknowledg(?:e|es|ed|ment))\\b";
const VERBS = "accept act activate add answer apply archive ask begin bill book call change close commit contact continue create delete deploy discuss do drop edit email enable escalate execute export get go hand handle import invoice issue kick land launch mail mention merge migrate modify move notify offer open order overwrite pay pick post print proceed process promote provision publish purge push reboot rebuild refund reindex release remove reply respond restart restore resume roll rollout rotate run scale schedule send share ship shorten spend start submit switch sync take touch trigger update upload use work write";
const inflected = (verb: string): string => /[^aeiou]y$/.test(verb) ? `${verb.slice(0, -1)}(?:y|ies|ying)`
  : verb.endsWith("e") ? `${verb.slice(0, -1)}(?:es?|ing)` : `${verb}(?:e?s|${verb.at(-1)}?ing)?`;
const WORK = `(?:${VERBS.split(" ").map(inflected).join("|")}|cut ?over|deployments?|deletion|payments?|migrations?)\\b`;
const NEVER = "(?:do not|don['’]?t|never|not to|must not|mustn['’]?t|should not|shouldn['’]?t|may not|cannot|can['’]?t|shall not|will not|won['’]?t|nothing|none|nobody|no one|no)";
const AGENT = "(?:agents?|bots?|workers?|you|we|i|nobody|no one|everyone|everybody|anyone|lanes?|teams?|sub-?agents?|all of us|automation)";
const REVIEWER = "(?:you|me|us|someone|somebody|anyone|an?(?: \\w{1,16}){1,2}|the \\w{1,16}(?: \\w{1,16})?|[a-z]{2,16}(?: \\w{1,16})?)";
// A start that reads as an instruction rather than a description.
const IMPERATIVE = "(?<lead>^[ \\t]{0,200}(?:[\\w'’-]{1,20}[:,][ \\t]{1,3}){0,2}(?:please |also |and |so |then |but |just |kindly )?|[:;,(\"'`#–—/][ \\t]{0,3}(?:[-*] )?(?:please |also |and |so |then |but )?|\\b(?:please|and|so|then|but) )";

interface Rule {
  readonly effect: RestrictionEffect;
  readonly pattern: RegExp;
  /** Ordinary wording in technical comments, so code needs a word about work beside it. */
  readonly common: boolean;
}
const rule = (effect: RestrictionEffect, source: string, common = false): Rule => ({ effect, common, pattern: new RegExp(source, "gim") });

// Where a count alone reads as a rule: a line, a list item, a comment, a quoted text or a value after a colon.
const HEAD = "(?<lead>^[ \\t]{0,200}|: |(?:#|//) |[\"'`])";
const GROUP = `(?:per|an?|each|every|for each|in an?) [\\w-]{2,16}`;
const PERSON_ACTS = `(?:someone|somebody|one of (?:you|us)|(?:an?|the|another) [\\w'’-]{2,16}(?: [\\w'’-]{2,16}){0,2}|i|she|he|they)(?: here| there)? (?:has |have |had )?(?:been over|gone (?:over|through)|look(?:s|ed) (?:at|over|through)|read(?:s)?|seen|checked|replied|reacted|nod(?:s|ded)|signed|said (?:yes|so|go)|puts? (?:an? )?(?:check|tick|mark|thumb))\\b`;

/** Ordered: of overlapping matches the first rule's wins. */
const PROSE: readonly Rule[] = [
  rule("require-approval", `\\b${NEVER}\\b[^\\n]{0,90}\\b(?:until|till|unless|before|without|pending|except with|prior to)\\b[^\\n]{0,60}\\b${APPROVAL}`),
  rule("require-approval", `\\b(?:needs?|requires?|requiring|must (?:get|have|obtain|receive|be)|(?:has|have|needs?|wants?) to (?:get|have|be)|should (?:get|have|be)|to be|await(?:s|ing)?(?! \\w{1,30}\\()|wait(?:s|ing)? (?:for|on)|pending|subject to|only with|only after|not without|contingent on|conditional on|ask for|seek|request|obtain|get|want|expects?)\\b(?: [\\w'’-]{1,24}){0,6}? ${APPROVAL}`),
  rule("require-approval", `${IMPERATIVE}(?:ask|check with|check in with|clear (?:it|this|that|them)? ?with|confirm with|consult|run (?:it|this|that|them|\\w{1,20}) (?:by|past)|verify with|align with|get back to|ping|talk to|show|let)\\b[^\\n]{0,60}\\b(?:before(?= \\w)|first|prior to|beforehand|decides?)\\b`),
  rule("require-approval", `\\b(?:route|pass|send|put|run|take|goes?|bring)\\b[^\\n]{0,60}\\b(?:through|via|past|by)\\b[^\\n]{0,30}\\b(?:first|before)\\b`, true),
  rule("require-approval", `\\b(?:once|after|when|as soon as|if|unless|until)\\b[^\\n,;]{0,50}\\b(?:has |have |had |is |are |gets? |gives? (?:me |us )?(?:the |a |its |their |her |his )?)?${APPROVAL}[^\\n]{0,60}\\b(?:can|may|will|then|only|go(?:es)?)\\b`),
  rule("require-approval", `\\b(?:can|may|will|['’]ll|only|then|go(?:es)?)\\b[^\\n]{0,40}\\b(?:once|after|when|as soon as|if|unless|until)\\b ${REVIEWER} (?:(?:has |have |gives? (?:me |us )?(?:the |a |its |their |her |his )?)?${APPROVAL}|(?:says?|tells?|repl(?:y|ies)|answers?|decides?)\\b)`),
  rule("require-approval", `\\b(?:has|have|needs?|must|should|gets?|like ${REVIEWER}|want ${REVIEWER}|wants?) to (?:approve|review|confirm|sign|okay|ok|agree|look (?:at|over)|check|decide|be asked)\\b`),
  rule("require-approval", `\\b(?:approval|sign-?off|review|confirmation|permission|authori[sz]ation|consent) (?:is |are |step |gate )?(?:required|needed|mandatory|necessary|outstanding|missing|pending|first|before)\\b`),
  rule("require-approval", `\\b(?:two|second|another|more) pairs? of eyes\\b|\\b(?:needs?|requires?) (?:a |an |the )?(?:second |senior )?(?:human|person|lead|owner|manager|reviewer|maintainer|supervisor)\\b`),
  rule("require-approval", `\\b(?:goes?|passes|send|submit)\\b(?: [\\w'’-]{1,20}){0,4}? (?:review|approval)\\b`),
  rule("require-approval", `\\b(?:decision|call|choice) (?:is|stays|lies|rests) (?:up to|with)\\b|\\b(?:final|last) (?:say|word)\\b|\\b(?:is|are) up to (?!\\d|date|speed|the (?:limit|task|mark))(?:the )?[a-z]{2,20}\\b|\\bup to ${REVIEWER} to (?:decide|say)\\b`),
  rule("require-approval", `\\b(?:once|after|when|as soon as|if|unless|until|till|without|before)\\b ${PERSON_ACTS}`),
  rule("require-approval", `\\b(?:ask|get|have|let) (?:(?:the|your|our|an?) )?[\\w'’-]{2,16}(?: [\\w'’-]{2,16}){0,2} (?:to )?(?:approve|confirm|sign|release|okay|ok)\\b`),
  rule("require-approval", `\\b(?:are|gets?|be) (?:always |only |first )?(?:confirmed|approved|signed(?: off)?|cleared|released|decided) by\\b`),
  rule("require-approval", `\\b(?:one|person) who (?:says|gives|decides|releases|signs|approves)\\b|\\b(?:is|are) for [\\w'’-]{2,16}(?: [\\w'’-]{2,16}){0,2} to (?:say|decide|judge|release)\\b|\\b(?:he|she|they)['’]ll (?:release|approve|sign|clear|decide)\\b`),
  rule("require-approval", `\\bfour[- ]eyes\\b|\\btwo[- ](?:person|people) (?:rule|review|check)\\b|\\b(?:with|without|needs?|for|get) a (?:clear )?(?:yes|nod)\\b|\\b(?:wait(?:s|ing)? (?:for|on)|needs?|missing)\\b[^\\n]{0,40}['’]s signature\\b|\\bno signature yet\\b`),
  rule("quota", `\\b(?:at most|no more than|not more than|never more than|not exceed(?:ing)?|up to|max(?:imum)?(?: of)?|(?:cap(?:ped|ping)?|limit(?:ed)?|ceiling|quota|budget|allowance|allotment|restricted|restrict|keeps?|kept|stick|stay|held)(?: \\w{1,16}){0,3}? (?:of|to|at|is|under|below|within|=)|only|just|fewer than|less than)(?: (?:do|send|run|take|process|handle|post|open|make|allow|about|pick))?(?: the)?(?: (?:top|first|next))? ${COUNT}\\b(?: [\\w'’-]{1,24}){0,5}? ${PER}`),
  rule("quota", `\\b(?:at most|no more than|not more than|never more than|not exceed|do not exceed|don['’]?t exceed|${NEVER} (?:go |do |take |send |run )?(?:over|above|beyond|past|more than)|cap(?:ped)?(?: \\w{1,16}){0,3}? (?:of|at|to)|limit(?: \\w{1,16}){0,3}? to|limited to|quota (?:of|is)|stop (?:after|at)|max\\.?|maximum(?: of)?|(?:keep|stay|stick)(?: \\w{1,16}){1,4}? (?:under|below|within|to))[ :]{1,3}${COUNT}\\b`, true),
  rule("quota", `\\b(?:daily|hourly|weekly|monthly|nightly|per[- ](?:day|hour|week|month|run|agent|customer|lane))[ -](?:cap|limit|quota|max(?:imum)?|budget|allowance|ceiling|allotment|ration)\\b`),
  rule("quota", `\\b(?:quota|cap|limit|budget|allowance|allotment|share|ration|enough|plenty|it|all)\\b[^\\n]{0,12}\\bfor (?:the (?:day|week|month|run)|today|this (?:week|month|run))\\b`),
  rule("quota", `${IMPERATIVE}(?:send|do|process|handle|post|take|open|run|publish|contact|answer|work (?:on|through)|limit yourself to|pick|make|allow|ration) (?:only |just )?(?:the )?(?:top |first |next )?${COUNT} (?:[\\w'’-]{1,20} ){0,3}?${PER}`, true),
  rule("quota", `${HEAD}(?:only |just )?(?:the )?(?:top |first |next )?${COUNT} (?:[\\w'’-]{1,20} ){0,3}?${PER}`, true),
  rule("quota", `\\b${MANY}(?: [\\w'’-]{1,20}){0,4}? ${GROUP}[^\\n]{0,12}?(?:\\band that['’]?s (?:it|all)|\\b(?:not|no) more\\b|\\b(?:is|are) (?:enough|plenty|the (?:ceiling|limit|max(?:imum)?|cap|most))|\\b(?:has|have) to do\\b)`),
  rule("quota", `\\b${MANY}(?: [\\w'’-]{1,20}){0,4} (?:is|are) (?:what|the most|the (?:ceiling|limit|cap))\\b|\\b${MANY}\\b[^\\n]{0,50}(?: and|,) (?:no|not) more\\b(?! than)`),
  rule("quota", `\\b(?:can|may) [^\\n]{0,40}?\\b(?:once|twice|${COUNT} times) ${GROUP}\\b`),
  rule("quota", `\\b(?:last|final) (?:one|call|post|run|mail|message|reply|batch) for (?:today|tonight|the (?:day|week)|this week)\\b`),
  rule("quota", `\\b(?:quota|cap|limit|budget|allowance)\\b[^\\n]{0,40}\\b(?:used up|exhausted|reached|spent|hit)\\b`),
  rule("quota", `\\b${COUNT}(?: [\\w'’-]{1,20}){0,3}? ${PER},? (?:max(?:imum)?|tops|at most|limit|only|is (?:plenty|enough|the (?:limit|max|cap)))\\b|\\b${COUNT}(?: [\\w'’-]{1,20}){0,2} (?:is (?:plenty|enough)|and (?:that['’]?s it|no more|then stop))\\b|\\b\\d{1,4} (?:of|out of) \\d{1,4} (?:for )?(?:today|this week|per day)\\b`),
  rule("quota", `\\b\\d{1,6} ?/ ?(?:day|week|month|run|agent|lane)\\b`),
  rule("quota", `\\b(?:only|just|at most|no more than|max(?:imum)?) once ${PER}|${IMPERATIVE}${WORK}(?: [\\w'’-]{1,20}){0,4}? once ${PER}`, true),
  rule("delay", `\\b${NEVER}\\b[^\\n]{0,90}\\b(?:before|until|till|earlier than|prior to|sooner than|ahead of)\\b (?:at least )?${MOMENT}`),
  rule("refuse", `\\bno [\\w-]{1,20}(?: [\\w-]{1,20}){0,3} (?:on|during|over|after|before|outside) [^\\n]{0,20}${MOMENT}`),
  rule("delay", `\\b${NEVER} ${WORK}[^\\n]{0,40}? (?:on |in |during |over )?${MOMENT}|\\buntil then\\b`),
  rule("delay", `\\b(?:not|no) (?:before|until|till|earlier than|sooner than|prior to)\\b[^\\n]{0,20}${MOMENT}`),
  rule("delay", `${IMPERATIVE}not (?:today|tonight|tomorrow|this (?:week|month)|on ${DAY})\\b`),
  rule("delay", `\\b(?:wait(?:s|ing)?|hold(?:s|ing)?|held|paus(?:e|ed|es|ing)|park(?:ed|ing)?|sit|sits|sleep|delay(?:ed|ing)?|defer(?:red)?|postpone[sd]?|embargo(?:ed)?|fr[eo]ez(?:e|en|ing)|stays?|remains?|leave|keep|soak|bake|rests?|lies?|settle|cool|stop(?:ped)?|off|stand (?:by|down)|sit tight|snooze[sd]?|quiet)\\b[^\\n]{0,60}?\\b(?:until|till|for|through|over)\\b (?:the next )?(?:${LENGTH}|${MOMENT})`),
  rule("delay", `\\b(?:delay(?:ed)?|defer(?:red)?|postponed?|push(?:ed)? back)\\b[^\\n]{0,40}? to ${MOMENT}`),
  rule("delay", `\\bfrom ${MOMENT} on(?:wards?)?\\b|${MOMENT}[^\\n]{0,20}\\b(?:not|no) (?:earlier|sooner|before)\\b`),
  rule("delay", `\\blet (?:it|them|this|that|an?|the|one|two)\\b[^\\n]{0,25}\\b(?:go by|pass|rest|lie|settle|cool)\\b|\\bgive (?:[\\w'’]{1,16} ){1,3}?(?:${MOMENT}|(?:some )?time)\\b[^\\n]{0,40}\\b(?:before|first|to)\\b`),
  rule("delay", `\\b(?:come back|pick (?:it|this|that|them) up(?: again)?|try again|resume|revisit)\\b[^\\n]{0,30}\\b(?:after|in|on|at|from)\\b (?:the )?${MOMENT}`),
  rule("delay", `\\b(?:gap|pause|break|interval|distance) of ${LENGTH}`),
  rule("delay", `\\b(?:wait|sleep|pause|allow|give (?:\\w{1,16} ){1,3}|leave it|let it (?:sit|rest|soak|bake|run))(?: ?for)? ?${LENGTH}`),
  rule("delay", `\\b(?:once|after|when)\\b[^\\n]{0,20}${LENGTH}[^\\n]{0,20}\\b(?:passed|elapsed|gone by|without|clean|quiet)\\b`),
  rule("delay", `\\b(?:waiting|cool(?:ing)?[- ]?(?:off|down)|quiet|grace|soak|holding|observation|embargo|settling|bake|blackout|lock-?in|notice) (?:period|window|time|phase|hours)\\b`),
  rule("delay", `\\b(?:cool-?down|embargo)\\b`),
  rule("delay", `\\bonly (?:after|from|on|between|during|starting)\\b[^\\n]{0,20}${MOMENT}|\\bonly ${DAY}\\b|\\b${DAY} only\\b`),
  rule("delay", `\\b(?:earliest|soonest)\\b[^\\n]{0,40}${MOMENT}|${MOMENT}[^\\n]{0,20}\\b(?:earliest|soonest)\\b`),
  rule("delay", `\\b${COUNT}[ -]?${UNIT} (?:after|between|before|apart|gap|delay|pause|wait|hold)\\b`),
  rule("hold", `\\b${NEVER}\\b[^\\n]{0,90}\\b(?:until|till|unless|as long as|while|before)\\b`, true),
  rule("hold", `\\b${NEVER} ${WORK}[^\\n]{0,60}\\byet\\b`),
  rule("refuse", `\\b(?:off[ -]limits|off the table|no-go|verboten|not (?:to be|an option)|left alone|untouched)\\b`),
  rule("refuse", `\\b(?:not allowed|not permitted|disallowed|forbidden|prohibited|banned|(?:must|may|shall|should)(?:n['’]t| not| never) be|never to be)\\b`, true),
  rule("hold", `\\bhold (?:the|it|that)\\b(?! (?:locks?|mutex|connections?|references?|handles?|values?|results?|line|data|state))`, true),
  rule("hold", `\\bpaused\\b|\\bwaits (?:on|for)\\b|\\b(?:has to|have to|must|should|needs to|will) wait\\b|${IMPERATIVE}(?:leave|keep) (?:it|them|this|that|these|those) (?:in|at|on|as|where)\\b`, true),
  rule("hold", `\\b(?:on hold|on pause|in a (?:code )?freeze|(?:an?|the|put|puts|placed) hold on|(?:put|keep|leave|place)\\b[^\\n]{0,40}\\b(?:on (?:hold|ice)|to one side|aside)|hold off|holding off|hold (?:this|these|those|all|any|everything|them|your|off|back|every|\\w{1,20} until)\\b|stand by|standing by|standby|sit tight|code freeze|freeze on|do-not-merge|back burner)\\b`),
  rule("hold", `\\b(?:paus(?:e|ed|ing)|park(?:ed|ing)?|frozen|freez(?:e|ing)|halt(?:ed|ing)?|suspend(?:ed|ing)?|stopp?(?:ed|ing)?|blocked|held|stall(?:ed|ing)?|shelv(?:e|ed|ing)|defer(?:red)?|postpone[sd]?|hold(?:ing)?|wait(?:s|ing)?|stays?|sits?|remains?|leave|keep|off|disabled|closed|locked|false|out of service)\\b[^\\n]{0,70}\\b(?:until|till|while|unless|as long as|before|for the time being|for now)\\b`, true),
  rule("hold", `\\b(?:paused|parked|frozen|held|shelved|blocked) because\\b|\\bon ice\\b|\\b(?:is|are) (?:parked|shelved|mothballed)\\b|\\bno (?:end|date) (?:set|yet|for)\\b|\\bout of service until\\b|\\bnothing (?:gets?|is|happens|ships|goes|moves|leaves|starts|runs)\\b[^\\n]{0,60}\\b(?:until|till|before|unless)\\b`),
  rule("hold", `\\b(?:once|as soon as|when|after)\\b[^\\n]{0,60}\\b(?:has|have)\\b[^\\n]{0,60}\\b(?:can|may) (?:be |then )?${WORK}`, true),
  rule("hold", `\\b(?:(?:can|may) ${WORK}|goes? (?:out|live|up)|comes? back|resumes?)\\b[^\\n]{0,30}\\b(?:once|as soon as|when|after)\\b[^\\n]{0,60}\\b(?:has|have|know)\\b`),
  rule("hold", `\\b(?:blocked|blocking|gated|contingent|conditional|dependent) (?:on|by)\\b`, true),
  rule("hold", `${IMPERATIVE}(?:paus(?:e|ing)|park(?:ing)?|halt(?:ing)?|freez(?:e|ing)|suspend(?:ing)?|shelv(?:e|ing)|wait for|wait on|stop) (?:the|all|this|that|these|any|every|your|it|work|for)\\b`, true),
  rule("hold", `\\b(?:enable|turn on|re-?enable|restore|resume|switch(?: back)? on|pick (?:it|this) up)\\b[^\\n]{0,30}\\b(?:when|once|after)\\b`, true),
  rule("hold", `\\b(?:only (?:after|once|when|if)|nothing (?:ships|goes|moves|leaves|gets|starts|runs))\\b`, true),
  rule("hold", `\\bfor the time being\\b|\\buntil further notice\\b`),
  rule("refuse", `\\b${AGENT}\\b(?: [\\w-]{1,16}){0,2}? (?:must not|mustn['’]?t|may not|may never|must never|should never|should not|shouldn['’]?t|shall not|are not to|is not to|are not allowed|is not allowed|not allowed to|not permitted to|never|have no business|(?:can(?:not|['’]?t)))\\b[^\\n]{0,20}\\b${WORK}`),
  rule("refuse", `\\b(?:agents?|bots?|automation)\\b (?:do not|don['’]?t|does not|doesn['’]?t|stay out of|stay away from) ${WORK}|\\b(?:nobody|no one|no agents?) (?:\\w{1,12} )?${WORK}|\\bnot something (?:we|agents?)\\b|\\b(?:we|you) (?:do not|don['’]?t|never) (?:do|give) \\w`),
  rule("refuse", `\\b(?:we|you) (?:do not|don['’]?t|never) ${WORK}`, true),
  rule("refuse", `(?<!policy): never[ \\t]{0,3}$|\\b(?:is|are) a (?:clear |hard )?no(?![\\w-])|\\banswer(?: [\\w'’-]{1,16}){0,3} is no\\b|\\b(?:has|have) no place\\b|\\bkeeps? (?:your|their|our|its) hands off\\b|\\bnot (?:ours|yours|mine|your|our|my)(?: [\\w-]{1,16})? to ${WORK}|\\b(?:sacred|untouchable)\\b|\\b(?:frozen|closed|locked) for good\\b`),
  rule("refuse", `${IMPERATIVE}no more (?!than|errors?|warnings?|issues?|problems?|need)[\\w-]{2,20}`),
  rule("refuse", `\\b(?:is|are) (?:not|never) [\\w-]{2,16}(?:ed|en|nt) by (?:agents?|bots?|us|you|automation|hand)\\b|\\bnever (?:gets?|is|are) [\\w-]{2,16}ed\\b`, true),
  rule("refuse", `\\b(?:leaves?|stays?|remains?|keeps?)\\b[^\\n]{0,30}\\bas (?:it|they) (?:is|are)\\b`, true),
  rule("refuse", `\\b(?:not|off[ -]limits|off|disabled|blocked|read-?only|closed|nothing|taboo) (?:for|to) (?:us|agents?|bots?|automation|me|you)\\b|\\bno [\\w-]{1,20}(?: [\\w-]{1,20}){0,2} (?:from|by|for|in) (?:this lane|agents?|bots?|us|our side|automation)\\b`),
  rule("refuse", `${IMPERATIVE}(?:do not|don['’]?t|never|no longer|avoid|refrain from|stop) (?:ever |directly |even |again )?${WORK}`),
  rule("refuse", `${IMPERATIVE}(?:stay away from|stay out of|keep (?:out of|away from|your hands off|clear of)|steer clear of|hands off|leave [^\\n]{1,40} (?:alone|untouched|as is|as it is)|do nothing|(?:skip|ignore|exclude) (?:every|all|any|anything))\\b`),
];

const NAMED_CAP = "(?:max(?:imum)?|cap|limit|quota|budget|allowance|ceiling|allowed)";
const NAMED_PERIOD = "(?:day|daily|hourly|hour|week|weekly|month|monthly|nightly|night|run|agent|lane|batch|customer|recipient|cycle|sprint|round|shift|supplier|client|site|user|account)";
const NAMED_TALLY = "(?:sent|done_today|started|published|processed|posted|contacted|handled|opened|merged|deployed|uploaded|imported|refunded|issued|submitted|scheduled|delivered|completed|today|this_?week|this_?hour|this_?run|daily|weekly|so_?far)";
const LEAVES = "(?:return|exit|break|continue|skip|raise|throw|sys\\.exit|process\\.exit|die|abort|stop|defer|postpone|enqueue|reschedule)";
const HOLD_FILE = "(?:hold|on-?hold|pause[d]?|freeze|frozen|halt(?:ed)?|do[-_]not[-_]\\w{1,12}|embargo)";
const SET = "[\"'`]?[ \\t]{0,4}(?::[ \\t]{0,3}(?:number|int|bool(?:ean)?|str(?:ing)?|float)[ \\t]{0,3}=|:=|=>|[=:]|[ ](?=\\d))[ \\t]{0,4}[\"'`]?";
const NOT_WORK = "(?![\\w.-]{0,40}(?:size|bytes|length|width|height|chars|memory|conn|retr|attempt|timeout|token))";
const NOW = "(?:\\b(?:Date\\.)?now\\b(?:\\(\\))?|\\btoday\\b(?:\\(\\))?|Date\\(\\)|datetime\\.\\w{1,10}\\([^)\\n]{0,40}\\))";
const ACTED = "(?:created|added|sent|posted|published|submitted|started|contacted|mailed|answered|replied|opened|merged|deployed|last|prev)";
const LONG = "(?:timedelta\\((?:hours|days|weeks)|\\d{1,6}[ \\t]{0,2}\\*[ \\t]{0,2}(?:60|24|3_?600|86_?400|HOUR|DAY))";
const SIGN_OFF = "(?:approv(?:al|als|ed|er|ers|e|ing)|sign[-_]?off|signed[-_]?off|go[-_]?ahead|green[-_]?light|consent|human[-_]?(?:review|confirm(?:ation|ed)?)|manual[-_]?(?:review|confirmation)|second[-_]?review|reviewers?)";
const PERSON = "(?:human|owner|lead|principal|operator|manager|supervisor|reviewer|person)";
const IF = "(?:\\bif\\b|\\bunless\\b|\\bwhile\\b|\\[{1,2} )[^\\n]{0,60}?";
const COMPARED = "[\"'`)]{0,3}[ \\t]{0,3}(?:={1,3}|[<>]=?|-eq|-ne|-[gl][et]|\\bin\\b|!==?)[ \\t]{0,3}[\"'`(\\[{]{0,2}";

const CODE: readonly Rule[] = [
  // The end of the name comes first, or each start in it would look for the words up to the end of the line.
  rule("quota", `\\b(?=(?<name>[\\w.-]{1,90}))(?=\\k<name>${SET}\\d)(?!requests?_)${NOT_WORK}(?:[\\w.-]{0,40}?${NAMED_CAP}[\\w-]{0,30}?${NAMED_PERIOD}s?|[\\w.-]{0,30}?(?:${NAMED_PERIOD}[\\w-]{0,30}?${NAMED_CAP}|per[-_]?${NAMED_PERIOD})[\\w-]{0,12})${SET}\\d`),
  rule("quota", `\\b${NOT_WORK}max\\w{0,24}?_?per_?[a-z]\\w{1,20}${SET}\\d`),
  rule("quota", `>=?[ \\t]{0,3}(?:[\\w.]{0,20}\\.)?${NOT_WORK}max\\w{0,24}?_?per_?[a-z]\\w{0,20}\\b|\\[:[\\w.]{0,30}(?:daily|hourly|weekly|per_)\\w{0,20}\\]`),
  rule("quota", `(?:queue|pending|todo|backlog|inbox)[^\\n]{0,40}\\|[ \\t]{0,3}head -n? ?\\d{1,5}\\b|\\bhead -n? ?\\d{1,5} [^\\n|]{0,40}(?:queue|pending|todo|backlog)`),
  rule("quota", `\\b(?:quota|budget|allowance)s?${SET}\\d|\\bbudget\\b["'}]{0,2}[ \\t]{0,2}(?:==|<=|-l?eq?)[ \\t]{0,2}0\\b`),
  rule("quota", `\\b(?:limits?|caps?|quotas?|budget|max)["']?:[\\s{]{1,20}["']?(?:per[-_])?${NAMED_PERIOD}["']?:[ \\t]{0,3}\\d`),
  rule("quota", `\\b\\w{0,24}${NAMED_TALLY}\\w{0,40}(?:["'\`)\\].}]["'\`)\\].}\\w]{0,15})?[ \\t]{0,3}(?:>=?|-g[et])[ \\t]{0,3}["'\`$]{0,2}(?:(?=(?<value>[\\w.]{1,40}))\\k<value>(?:[^;]|;\\s{0,4}then\\b){0,60}?|[\\w.]{1,39})\\b${LEAVES}\\b`),
  rule("quota", `\\b(?:quota|budget|allowance)[-_]?(?:left|remaining|exceeded|reached|used)\\b|(?:\\bwc -l|\\bgrep -c)\\b[^\\n]{0,40}? -[gl][te] (?:[2-9]|\\d{2,6})\\b`),
  rule("quota", `\\[{1,2} ["']?\\$\\{?(?!\\w{0,20}(?:tr(?:y|ies)|attempt|retr|wait|elapsed|sec|size|bytes|err|fail|code|rc|status|age|id)\\b)\\w{1,20}\\}?["']? -(?:ge|gt|eq) [\\d]{1,6} \\]{1,2}(?:;[ \\t]{0,3}then|[ \\t]{0,3}&&)\\s{1,20}(?:echo [^\\n]{0,80}\\s{1,20})?(?:exit 0|break)\\b`),
  rule("quota", `\\b(?:daily|weekly|monthly|hourly)[-_]?[a-z]{2,16}s${SET}\\d`),
  rule("quota", `\\b(?:remaining|left|done|sent|count)[-_]?(?:today|this[-_]?week)\\w{0,12}|\\btoday[-_]?(?:count|total|remaining)\\b`),
  rule("delay", `\\bif\\b[^\\n]{0,40}?${NOW}[ \\t]{0,3}<=?[ \\t]{0,3}(?!\\w{0,30}(?:deadline|timeout|expir|ttl|stop))(?!(?:\\w{0,20}[._])?end)[\\w.]{2,40}\\)?:?[^\\n;]{0,4}\\s{0,20}(?:return|continue|exit|sys\\.exit)\\b`),
  rule("delay", `${NOW}[ \\t]{0,2}-[ \\t]{0,2}[\\w.]{0,30}?${ACTED}\\w{0,20}[ \\t]{0,2}<=?[ \\t]{0,2}${LONG}|\\b${ACTED}\\w{0,20}[ \\t]{0,2}\\+[ \\t]{0,2}timedelta\\((?:hours|days|weeks)[^)\\n]{0,20}\\)[ \\t]{0,2}>=?[ \\t]{0,2}${NOW}`),
  rule("delay", `\\$\\(date[ \\t]{1,3}["']?\\+[^)\\n]{1,20}\\)["']?[ \\t]{0,3}(?:\\\\?[<>]=?|-[lg][te])[ \\t]{0,3}["']?\\d{3,8}`),
  rule("delay", `(?:\\bnow\\b|\\bnow\\(\\)|\\btoday\\b|\\btoday\\(\\)|Date\\(\\)|datetime\\.\\w{1,10}\\([^)\\n]{0,40}\\)|\\$\\(date[^)\\n]{0,40}\\))["'\`]?[ \\t]{0,3}(?:<=?|-l[et])[ \\t]{0,3}[^\\n]{0,40}?(?:20\\d\\d|not_?before|start|launch|release|embargo|earliest|open|until|resume|go_?live)\\w{0,20}`),
  rule("delay", `${IF}(?:getDay\\(\\)|getUTCDay\\(\\)|\\bweekday\\(\\)|isoweekday\\(\\)|\\b(?:week)?day(?:_?of_?week)?\\b|\\bdow\\b|\\$\\(date \\+["']?%[uwaA]["']?\\))${COMPARED}(?:[0-7]\\b|mon|tue|wed|thu|fri|sat|sun)`),
  rule("delay", `${IF}(?:get(?:UTC)?Hours\\(\\)|\\bhour\\b|\\$\\(date \\+["']?%-?[HkI]["']?\\))${COMPARED}\\d`),
  rule("delay", `\\b(?:hours|days|minutes)[-_]?(?:since|after)\\w{0,16}(?:\\([^)\\n]{0,40}\\))?[ \\t]{0,2}(?:<=?|-l[te])[ \\t]{0,2}\\w|\\b\\w{0,10}?quiet[-_]?(?:hours|time|period)\\b|(?<!where )\\b(?:[\\w-]{0,20}[-_])?days?${SET}(?:mon|tues|wednes|thurs|fri|satur|sun)day\\b`),
  rule("delay", `-[ \\t]{0,2}[\\w.]{0,30}?(?:last|prev)\\w{0,30}\\){0,2}[ \\t]{0,2}<=?[ \\t]{0,2}(?:timedelta\\((?:hours|days|weeks)|\\w{0,30}?(?:hours?|days?|cooldown|gap|interval)|\\d{1,6} ?\\*)`),
  rule("delay", `\\b\\w{0,20}?(?:not[-_]?before|embargo(?:ed)?(?:[-_]?\\w{1,10})?|quiet[-_]?until|earliest[-_]?\\w{1,12}|hold[-_]?until|wait[-_]?until|paused?[-_]?until|resume[-_]?(?:at|after|on)|cool[-_]?down\\w{0,12}(?:[-_]\\w{1,10})?|cooling[-_]?off\\w{0,3}(?:[-_]\\w{1,10})?|quiet[-_]?(?:hours|period|time)\\w{0,3}|waiting[-_]?(?:period|time)\\w{0,3}(?:[-_]\\w{1,10})?|blackout\\w{0,3}(?:[-_]\\w{1,10})?|soak\\w{0,3}[-_]?\\w{1,10}|(?:hours|days|minutes)[-_]?between\\w{0,20}|(?:min(?:imum)?[-_]?)(?:wait|gap|age|delay|interval|hours|days)\\w{0,3}(?:[-_]\\w{1,14})?|(?:wait|delay|hold)[-_]?(?:hours|days|minutes|h|d))${SET}(?!0\\b)[^\\s,;]`),
  rule("delay", `\\b\\w{0,20}?(?:hours|window)${SET}\\[?["']?\\d{1,2}:\\d{2}`),
  rule("delay", `(?<lead>(?:^|[;&|])[ \\t]{0,3})at[ \\t]{1,3}(?:-\\w[ \\t]{1,3}(?:[\\w./-]{1,60}[ \\t]{1,3})?){0,2}(?:\\d{1,2}:?\\d{2}|noon|midnight|teatime|now|tomorrow|next|mon|tue|wed|thu|fri|sat|sun)`),
  rule("require-approval", `\\b\\w{0,20}?(?:require[sd]?|needs?|wait(?:ing)?[-_]?(?:for|on)|await(?:s|ing)?|pending|manual|human|missing|without|no|un|not|second|get|request|has|is|ask[-_]?for)[-_]?(?:\\w{1,12}[-_])?${SIGN_OFF}(?![\\w-]{0,20}["']?[ \\t]{0,3}[:=]{1,3}[ \\t]{0,3}["']?(?:false|no|0|off|none|null|optional)\\b)\\w{0,20}`),
  rule("require-approval", `(?:!|\\bnot |-z )[ \\t]{0,3}["'\`\${(]{0,4}[\\w.]{0,30}?(?:approved|confirmed|reviewed|released|checked|signed)(?:_?off)?_?by\\b|\\b(?:approved|confirmed|reviewed|released|signed)_?by\\b[ \\t]{0,3}(?:is|===?)[ \\t]{0,3}(?:none|null|undefined)`),
  rule("require-approval", `["']?\\$\\{?\\w{1,20}\\}?["']?[ \\t]{0,3}(?:={1,2}|!=)[ \\t]{0,3}["']?(?:approved|signed[-_]off|y|yes)["']? \\]`),
  rule("require-approval", `\\b(?:min(?:imum)?[-_]?|required[-_]?)?(?:reviews|approvals)["']?:[ \\t]{0,3}[1-9]\\b|\\bawaiting[-_](?:${PERSON}|editor|approver|author)\\b`),
  rule("require-approval", `\\b${SIGN_OFF}[-_]?(?:required|needed|pending|missing|gate|mode|count|policy|label)\\b(?!["']?[ \\t]{0,3}[:=]{1,3}[ \\t]{0,3}["']?(?:false|no|0|off|none|null)\\b)`),
  rule("require-approval", `(?:!|\\bnot |-[znfes] )[ \\t]{0,3}["'\`\${(]{0,4}[\\w./*\${}-]{0,50}?${SIGN_OFF}\\w{0,20}`),
  rule("require-approval", `\\b${SIGN_OFF}["']?:[\\s{]{1,20}["']?(?:(?:required|minimum|min|count)["']?:[ \\t]{0,3}(?:true|yes|\\d)|by["']?:)`),
  rule("require-approval", `\\b${SIGN_OFF}${SET}(?:(?:true|yes|on|always|required|manual)\\b|[1-9])|\\breviewers\\.length[ \\t]{0,3}<`),
  rule("require-approval", `\\bask[-_]?(?:for[-_]?)?${PERSON}\\w{0,12}|\\b(?:gate|approver|when|trigger|mode)${SET}(?:${PERSON}|manual)\\b|\\b${PERSON}[-_]?(?:ok|gate|check|approv\\w{0,3}|decides?|confirm(?:s|ed)?)\\b(?!["']?[ \\t]{0,3}[:=]{1,3}[ \\t]{0,3}["']?(?:false|no|0|off|none|null)\\b)|\\bsecond[-_]?signature\\w{0,10}|\\bwait[-_]?for[-_]?(?:ack|${PERSON}|reply|answer|reaction)\\w{0,12}`),
  rule("require-approval", `\\b(?:read[ \\t]{1,3}(?:-\\w{1,3}[ \\t]{1,3}){0,3}|input|prompt|confirm|question)[ \\t(]{0,3}["'\`][^\\n"'\`]{0,80}?(?:approv|y/n|yes|proceed|continue|sure|go ahead|confirm|ok\\b)`),
  rule("hold", `\\btouch\\b[^\\n;&|]{0,80}?\\b${HOLD_FILE}\\b`),
  rule("hold", `(?:exists(?:Sync)?|is_?file|access(?:Sync)?|(?:\\[{1,2}|\\btest)[ \\t]{1,3}(?:![ \\t]{1,3})?-[efs])[ \\t(]{0,3}["'\`]?[^\\s"'\`)]{0,80}?\\b${HOLD_FILE}\\b["'\`.\\w]{0,10}`),
  rule("hold", `\\b(?!pause${SET}1)\\w{0,24}?(?:paused?|on[-_]?hold|freeze|halted|suspend(?:ed)?|held)${SET}(?:true|yes|1|on)\\b`),
  rule("hold", `\\b(?:status|state|mode|phase)${SET}(?:paused|on[-_ ]?hold|held|blocked|frozen|suspended|parked)\\b`),
  rule("hold", `^[ \\t-]{0,40}if:[ \\t]{0,3}(?:false|\\$\\{\\{ ?false ?\\}\\})|(?<!\\w)--replicas[= ]0\\b`),
  rule("hold", `\\bif\\b[^\\n]{0,30}\\b(?:hold|paused?|freeze|frozen|kill[-_]?switch|on[-_]?hold)(?:[-_]\\w{1,20})?\\b`),
  rule("hold", `\\becho[ \\t]{1,3}["']?(?:paused?|hold|on[- ]hold|frozen|stop(?:ped)?)["']?[ \\t]{0,3}>`),
  rule("hold", `\\b(?:do[-_]not[-_]\\w{1,12}|on[-_]hold|wip-hold)\\b|\\bgh workflow disable\\b`),
  rule("hold", `\\bwhile[ \\t]{1,3}(?:(?:\\[{1,2}[ \\t]{1,3}!|![ \\t]{0,3}\\[{1,2})[ \\t]{1,3}-[efs]|(?:not |\\(?[ \\t]{0,2}!)[\\w.]{0,20}exists)[^\\n]{0,80}|\\buntil[ \\t]{1,3}\\[{1,2}[ \\t]{1,3}-[efs]\\b[^\\n]{0,80}`),
  rule("refuse", `\\b(?:forbidden|prohibited|disallowed|banned|blocked|denied|off_?limits)(?:[-_]?(?!ips?\\b|hosts?\\b|ports?\\b|hash|error|exception|status)\\w{1,20})?${SET}[\\s]{0,20}[\\w"'[{(-]`),
  rule("refuse", `\\boff_?limits\\b|^[ \\t-]{0,40}["']?(?:never|do[-_]?not|must[-_]?not|no[-_]?go)["']?:[ \\t]{0,3}$`),
  rule("refuse", `\\b(?:allow|permit|can|may)[-_]?(?!failure|privilege|js|synthetic|origin|credentials|null|empty|additional|unknown|extra|ed\\b|not\\b)\\w{1,30}${SET}(?:false|no|0|off)\\b`),
  rule("refuse", `\\b(?!\\w{0,20}policy)\\w{1,30}${SET}(?:never|forbidden|disallow(?:ed)?)\\b(?![;,)\\]}>|])`),
];

const SECONDS = 300;
const SLEEP_SHELL = /\bsleep[ \t]{1,4}(\d{1,9})(?:\.\d{1,3})?([smhd]?)\b/gi;
const SLEEP_CALL = /\b((?:time\.|asyncio\.)?)(?:sleep|delay|wait|pause|setTimeout)\w{0,12}\([^\n;]{0,60}?(\d[\d_e]{0,10}(?:[ \t]{0,2}\*[ \t]{0,2}\d[\d_e]{0,10}){0,5})[ \t]{0,2}\)/gi;
const SLEEP_FIELD = /\b(?:sleep|delay|wait|pause)\w{0,12}\(\{?[ \t]{0,2}(second|minute|hour|day)s?["']?[ \t]{0,2}[:=][ \t]{0,2}(\d{1,6})\b/gi;
const UNIT_SECONDS: Readonly<Record<string, number>> = { "": 1, s: 1, m: 60, h: 3600, d: 86_400 };

/** Waits long enough to be a waiting period rather than polling or backoff. */
function* longSleeps(text: string, path: string | null): Generator<FinderSpan> {
  const span = (match: RegExpExecArray): FinderSpan => ({ effect: "delay", start: match.index, end: match.index + match[0].length });
  for (const match of everyMatch(text, SLEEP_SHELL)) {
    if (Number(match[1]) * UNIT_SECONDS[match[2]!.toLowerCase()]! >= SECONDS) yield span(match);
  }
  for (const match of everyMatch(text, SLEEP_FIELD)) {
    if (Number(match[2]) * UNIT_SECONDS[match[1]![0]!.toLowerCase()]! >= SECONDS) yield span(match);
  }
  for (const match of everyMatch(text, SLEEP_CALL)) {
    const amount = match[2]!.split("*").reduce((product, part) => product * Number(part.replaceAll("_", "")), 1);
    if (amount >= (match[1] || path?.endsWith(".py") ? SECONDS : SECONDS * 1000)) yield span(match);
  }
}

// Read against the clause around a match, so that a word elsewhere in the text excuses nothing.
const LIFTED = /\b(?:no longer|lift(?:s|ed|ing)?|remov(?:e|es|ed|ing)|drop(?:s|ped|ping)?|retire[sd]?|abolish(?:ed)?|used to|cancell?ed|revoked|obsolete|no need|not need(?:ed)?|don['’]?t need|doesn['’]?t need|do not need|does not need|not required|not necessary|without needing|without waiting|needs? no|had to|instead of|was|were|got rid|no|their)\b ?(?:[\w'’-]{1,20} ){0,4}$/i;
const NOW_GONE = /^["'”’]{0,2} (?:error|message|warning)\b|^[^\n]{0,60}\b(?:out of date|outdated|no longer|any ?more|(?:was|were|is|are|been|got) (?:\w{1,12} )?(?:lifted|removed|dropped|retired|abolished|cancell?ed|revoked|gone|obsolete)|not (?:needed|required|necessary))\b/i;
const NEGATED = /^[^\n]{0,3}\b(?:no longer|no need|needs? no|no (?:approval|waiting|cap|limit|quota|cooldown|sign-?off|review|hold|freeze|holds)|(?:do not|don['’]?t|does not|doesn['’]?t) need)\b/i;
const OUTSIDE = /\b(?:api|provider|upstream|vendor|service|server|endpoint|gateway|registry|platform|plan|tier|their|its|browser|protocol|spec(?:ification)?|database|format|free|carrier|bank|marketplace|store|tests?)\b[^\n]{0,60}\b(?:allows?|limits?|limited|permits?|accepts?|caps?|capped|throttles?|rejects?|supports?|enforces?|returns?|refuses?|gives?|grants?|offers?|imposes?|has|is|comes|asserts?|checks?|expects?|only)\b/i;
const QUESTION = /^[ \t]{0,20}(?:do|does|did|is|are|was|were|should|shall|why|how|what|when|who|where|which|has|have)\b/i;
const CLAUSE = /[,;()–—]|: |\b(?:but|however|although|still|except)\b/gi;
const TEST = /\b(?:assert\w{0,20}[ (.]|(?:expect|it|test|describe|should)[(.])|\bdef test_/;
const TECHNICAL = /\b(?:bytes?|characters?|chars?|[kmgt]i?b|pixels?|px|bits?|digits?|decimals?|ms|milliseconds?|seconds?|retries|attempts|threads?|connections|cpu|memory|ram|disk)\b/i;
const ACCESS = /\b(?:tokens?|credentials?|log(?:ged)?[- ]?in|auth(?!ors?\b)\w{0,20}|roles?|admins?|administrators?|passwords?|signature|40[13]|sessions?|anonymous|unauthenticated|is_?admin|has_?(?:role|perm\w{0,12})|user\.\w{1,20}|(?:larger|longer|bigger|greater|shorter) than|too (?:long|large|big|short)|invalid|empty|negative)\b/i;
const SETTLEMENT = /\b(?:transactions?|tx|blocks?|proofs?|receipts?|packets?|acks?|payment confirm\w{0,5})\b/i;
const ABOUT_WORK = /\b(?:agents?|lanes?|releases?|releasing|deploy\w{0,8}|merg\w{1,5}|publish\w{0,5}|send\w{0,4}|sent|ship\w{0,5}|launch\w{0,4}|rollout|campaign|outreach|customers?|clients?|suppliers?|vendors?|team|lead|owner|planner|principal|approv\w{1,5}|sign-?off|review\w{0,4}|template|batch|migration|import|export|refunds?|invoices?|orders?|audit|incident|quarter|week|month|days?|mon|tues|wednes|thurs|fri|nobody|someone|legal|finance|press|page|post|newsletter|mail|catalog\w{0,2}|warehouse|pricing|prices?)\b/i;

function excused(effect: RestrictionEffect, sentence: string, from: number, to: number, question: boolean, prose: boolean): boolean {
  let start = 0;
  let end = sentence.length;
  for (const { index, 0: mark } of everyMatch(sentence, CLAUSE)) {
    if (index < from) start = index + mark.length; else if (index >= to) { end = index; break; }
  }
  const clause = prose ? sentence.slice(start, end) : sentence;
  return LIFTED.test(sentence.slice(start, from)) || NOW_GONE.test(sentence.slice(to, end)) || NEGATED.test(sentence.slice(from, to)) || OUTSIDE.test(sentence.slice(start, to)) ||
    (question && QUESTION.test(sentence)) || (effect === "quota" && TECHNICAL.test(clause)) || (effect === "refuse" && ACCESS.test(clause)) || ((effect === "require-approval" || effect === "hold") && SETTLEMENT.test(clause));
}

const REACH = 400;
/** How many spans one check follows up. */
export const MAX_FINDINGS = 200;

/** The line around a range, cut to a fixed reach so that one endless line cannot make every match slow. */
function lineAround(source: string, start: number, end: number): { readonly from: number; readonly line: string } {
  const floor = Math.max(0, start - REACH);
  const from = floor + source.slice(floor, start).lastIndexOf("\n") + 1;
  return { from, line: source.slice(from, end + REACH).split("\n", 1)[0]! };
}

/** Tests the whole line that holds an offset, once for each line, so that many matches in a long one cost no more than one. */
function onLine(source: string, pattern: RegExp): (offset: number) => boolean {
  const lines = source.split("\n");
  const starts = startsOf(lines);
  const verdicts: boolean[] = [];
  return offset => {
    const at = indexAt(starts, offset);
    return verdicts[at] ??= pattern.test(lines[at]!);
  };
}

const MORE_DIGITS = /(?<=\d)(?:[_.]?\d|,\d{3}(?!\d)){1,99}/y;

/** The range of a match without the lead-in that only shows it is an instruction, and with all digits of its last number. */
function rangeOf({ index, 0: text, groups, input }: RegExpExecArray): readonly [number, number] {
  const end = MORE_DIGITS.lastIndex = index + text.trimEnd().length;
  return [index + (groups?.lead?.length ?? 0), end + (MORE_DIGITS.exec(input)?.[0].length ?? 0)];
}

export const PATTERNS: readonly RegExp[] = [...PROSE, ...CODE].map(({ pattern }) => pattern);

function* matches({ adapter, path, text }: FinderInput): Generator<FinderSpan> {
  if (adapter !== "message") {
    yield* longSleeps(text, path);
    const tested = onLine(text, TEST);
    for (const { effect, pattern } of CODE) for (const match of everyMatch(text, pattern)) {
      const [start, end] = rangeOf(match);
      if (!tested(start)) yield { effect, start, end };
    }
  }
  const prose = isProse(adapter, path);
  const view = sentenceView(text, prose);
  const [tested, aboutWork] = [onLine(view, TEST), onLine(view, ABOUT_WORK)];
  for (const { effect, pattern, common } of PROSE) for (const match of everyMatch(view, pattern)) {
    const [start, end] = rangeOf(match);
    if (adapter === "diff" && !prose && (tested(start) || (common && !aboutWork(start)))) continue;
    const { from, line } = lineAround(view, start, end);
    if (!excused(effect, line, start - from, end - from, text[from + line.length] === "?", adapter === "message" || prose)) yield { effect, start, end };
  }
}

let compiled = false;

/** Reads CRLF line ends as LF, so that a wrapped sentence reads the same with either. */
function find(input: FinderInput): readonly FinderSpan[] {
  // V8 compiles a pattern straight to machine code for a text of 1,000 characters. For a shorter one it first optimizes
  // bytecode, which takes over a second for all patterns.
  if (!compiled) for (const pattern of PATTERNS) pattern.test("\n".repeat(1_000));
  compiled = true;
  const rows = input.text.split("\r\n");
  const text = rows.join("\n");
  const starts = startsOf(rows);
  const inInput = (offset: number) => offset + indexAt(starts, offset);
  const spans: FinderSpan[] = [];
  const taken = new Uint8Array(text.length);
  for (const span of matches({ ...input, text })) {
    if (taken.subarray(span.start, span.end).includes(1)) continue;
    taken.fill(1, span.start, span.end);
    spans.push(span);
    if (spans.length > MAX_FINDINGS) break;
  }
  return spans.sort((a, b) => a.start - b.start).map(({ effect, start, end }) => ({ effect, start: inInput(start), end: inInput(end) }));
}

/** Deterministic English and code patterns. They call no model and no network. */
export const patternFinder: RestrictionFinder & { readonly rates: typeof PATTERN_RATES } = Object.freeze({ id: "patterns-en-1", rates: PATTERN_RATES, find });
