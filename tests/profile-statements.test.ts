import { describe, expect, it } from "vitest";
import { extractExplicitMemoryFact, extractProfileStatements, normalizePlaceLabel } from "../server/profile-statements";

// What a user says about themselves, read without a model. Precision matters more
// than recall: a wrongly saved name or home is worse than none, so the negative
// table below is as long as the positive one.

/** A change in a short form: "name=小明", "place/home=浦东", "forget:name". */
function brief(text: string): string[] {
  return extractProfileStatements(text).map((change) => {
    if (change.type === "upsert") return `${change.kind}${change.label ? `/${change.label}` : ""}=${change.value}`;
    if (change.type === "forget") return `forget:${change.kind}${change.label ? `/${change.label}` : ""}`;
    return change.type;
  });
}

describe("what the user says about themselves", () => {
  describe("a name", () => {
    it.each([
      ["我叫小明", "name=小明"],
      ["我叫小明。", "name=小明"],
      ["我叫小明啊", "name=小明"],
      ["我叫小明吧", "name=小明"],
      ["我叫 Tom", "name=Tom"],
      ["我叫李开复", "name=李开复"],
      ["我叫上官云", "name=上官云"],
      ["我的名字是李雷", "name=李雷"],
      ["我的名字叫韩梅梅", "name=韩梅梅"],
      ["我的名字是Tom", "name=Tom"],
      ["我的名字就是小明", "name=小明"],
      ["叫我小明", "name=小明"],
      ["叫我小明就行", "name=小明"],
      ["叫我小明就好", "name=小明"],
      ["叫我老王吧", "name=老王"],
      ["你可以叫我老王", "name=老王"],
      ["你可以叫我老王就行", "name=老王"],
      ["你就叫我阿杰", "name=阿杰"],
      ["其实你叫我阿杰就好", "name=阿杰"],
      ["请叫我小红", "name=小红"],
      ["Max，我叫小明", "name=小明"],
      ["麦克斯，我叫小明", "name=小明"],
      ["你好，我叫小明", "name=小明"],
      ["你好我叫小明", "name=小明"],
      ["对了，我叫小明", "name=小明"],
      ["嗯，叫我小明就行", "name=小明"],
      ["my name is Bob", "name=Bob"],
      ["My name is Bob.", "name=Bob"],
      ["my name is bob", "name=bob"],
      ["my name's Alice", "name=Alice"],
      ["My name is Anna Maria", "name=Anna Maria"],
      ["my name is Jean-Luc", "name=Jean-Luc"],
      ["Hi Max, my name is Alice", "name=Alice"],
      ["Hello, my name is Alice", "name=Alice"],
      ["call me Mike", "name=Mike"],
      ["Call me Mike.", "name=Mike"],
      ["please call me Mike", "name=Mike"],
      ["you can call me Mike", "name=Mike"],
      ["You can just call me Mike", "name=Mike"],
      ["you can call me Mike for short", "name=Mike"],
      ["call me Mike please", "name=Mike"]
    ])("takes %j", (text, expected) => {
      expect(brief(text)).toEqual([expected]);
    });

    it.each([
      // asking
      "我叫什么",
      "我叫什么名字",
      "我叫什么？",
      "你知道我叫什么吗",
      "我的名字是什么",
      "我叫小明吗",
      "我叫小明吗？",
      "我叫小明？",
      "我的名字是小明吗",
      "what's my name",
      "what is my name?",
      "do you know my name",
      "is my name Bob?",
      "my name is Bob?",
      // an order, not a name
      "我叫你小爱",
      "我叫你一声",
      "叫我一声",
      "叫我起床",
      "叫我下班",
      "叫我出来",
      "叫我吃饭",
      "你叫我去买菜",
      "我叫了一辆车",
      "我叫外卖",
      "我叫出租车",
      "我叫个车",
      "call me back",
      "call me later",
      "call me tomorrow",
      "call me when you get there",
      "call me at five",
      "call me a taxi",
      "call me an ambulance",
      "call me Uber",
      "call me crazy",
      "call me maybe",
      "call me ASAP",
      "call me Mike when you arrive",
      "call me mike", // a name that is not capitalised after "call me" is not told from a word
      "can you call me Mike?",
      // too ambiguous
      "I'm Bob",
      "I am Bob",
      "我是小明",
      "我是医生",
      "This is Bob",
      "他叫小明",
      "她叫小红",
      "my friend's name is Bob",
      "my name is not Bob",
      "my name is not important",
      "my name is Bob, not Robert",
      "my name is secret",
      "my name is what",
      // not names
      "我叫小明小明小明小明小明小明小明",
      "my name is Alexander Montgomery Wellington",
      "我叫小明但是你记不住",
      "叫我下车",
      "我叫张三来",

      "我叫那个谁",
      "我叫小明，不对，是小红",
      "我叫",
      "叫我",
      "my name is",
      "call me",
      "叫我1234",
      "my name is 12345"
    ])("does not take %j", (text) => {
      expect(brief(text)).toEqual([]);
    });

    it("takes the last name said when the user corrects themselves in a new clause", () => {
      expect(brief("我叫小明，不对，我叫小红")).toEqual(["name=小红"]);
    });

    it("does not take a name from what a name is quoted in", () => {
      expect(brief('他说"我叫小明"')).toEqual([]);
      expect(brief('"my name is Bob" is what he said')).toEqual([]);
    });
  });

  describe("home", () => {
    it.each([
      ["我家在浦东新区", "place/home=浦东新区"],
      ["我家在浦东。", "place/home=浦东"],
      ["我家就在世纪大道", "place/home=世纪大道"],
      ["我家的地址是世纪大道100号", "place/home=世纪大道100号"],
      ["我家地址是世纪大道100号", "place/home=世纪大道100号"],
      ["我家住址是世纪大道100号", "place/home=世纪大道100号"],
      ["我家的住址在上海市徐汇区漕溪北路88号", "place/home=上海市徐汇区漕溪北路88号"],
      ["我住在上海", "place/home=上海"],
      ["我住在浦东新区世纪大道100号", "place/home=浦东新区世纪大道100号"],
      ["我现在住在上海", "place/home=上海"],
      ["我目前住在杭州", "place/home=杭州"],
      ["我住在上海啦", "place/home=上海"],
      ["我家在上海，浦东新区", "place/home=上海，浦东新区"],
      ["我以前住在北京，现在住在上海", "place/home=上海"],
      ["对了，我家在浦东", "place/home=浦东"],
      ["Max，我住在苏州", "place/home=苏州"],
      ["我住在酒吧街", "place/home=酒吧街"],
      ["I live in Shanghai", "place/home=Shanghai"],
      ["I live in Shanghai.", "place/home=Shanghai"],
      ["i live in Shanghai", "place/home=Shanghai"],
      ["I live at 12 Main Street", "place/home=12 Main Street"],
      ["I live on Elm Street", "place/home=Elm Street"],
      ["I currently live in Berlin", "place/home=Berlin"],
      ["I live in New York now", "place/home=New York"],
      ["I live in Paris, France", "place/home=Paris, France"],
      ["I live in 浦东", "place/home=浦东"],
      ["my home is at 12 Main Street", "place/home=12 Main Street"],
      ["my home is in Boston", "place/home=Boston"],
      ["my home address is 12 Main Street", "place/home=12 Main Street"],
      ["my home is 12 Main Street", "place/home=12 Main Street"],
      ["my house is at 7 Oak Lane", "place/home=7 Oak Lane"],
      ["my address is 12 Main Street, Springfield", "place/home=12 Main Street, Springfield"],
      ["my address is 12 Main St. Springfield", "place/home=12 Main St. Springfield"],
      ["my current address is 9 Pine Road", "place/home=9 Pine Road"],
      ["home is Boston", "place/home=Boston"],
      ["home is at 12 Main Street", "place/home=12 Main Street"],
      ["Hi, I live in Boston", "place/home=Boston"],
      ["my name is Bob and I live in Paris", "name=Bob", "place/home=Paris"],
      ["my name is Bob and I like tea", "name=Bob"],
      ["我不住在浦东，我住在徐汇", "place/home=徐汇"],
      ["I live in Paris, but I am moving next week", "place/home=Paris"],
      ["I live in Paris and I work in Rome and I like it", "place/home=Paris", "place/work=Rome"]
    ] as Array<[string, ...string[]]>)("takes %j", (text, ...expected) => {
      expect(brief(text)).toEqual(expected);
    });

    it.each([
      // asking
      "我家在哪里",
      "我家在哪",
      "我家的地址是什么",
      "我住在哪里",
      "我住在上海吗",
      "我家在浦东吗？",
      "我家在浦东？",
      "你知道我住在哪吗",
      "where do I live",
      "where is my home?",
      "do I live in Shanghai",
      "I live in Shanghai?",
      "is my home in Boston?",
      "what's my address",
      // negation
      "我不住在上海",
      "我没住在上海",
      "我不在上海住",
      "我家不在浦东",
      "I don't live in Paris",
      "I do not live in Paris",
      "I no longer live in Paris",
      "my home is not in Boston",
      "my address isn't 12 Main Street",
      // past, future, wishes
      "我以前住在北京",
      "我曾经住在北京",
      "我之前住在北京",
      "我想住在上海",
      "我要住在上海",
      "我打算住在上海",
      "我将来住在上海",
      "我会住在上海",
      "我住在浦东，下个月搬家",
      "我住在浦东，明天搬走",
      "我住在这里的时候很开心",
      "我家以前在北京",
      "I used to live in Paris",
      "I want to live in Paris",
      "I will live in Paris",
      "I'm going to live in Paris",
      "I would like to live in Paris",
      "I lived in Paris",
      "I live in Paris until next month",
      // not an address
      "我住在这里",
      "我住在这附近",
      "我住在靠近学校的地方",
      "我住在离公司很近的地方",
      "我住在你家附近",
      "我住在公司旁边",
      "我家在公司对面",
      "我家在三楼",
      "我家在二楼",
      "我住在5楼",
      "我家在装修",
      "我家在漏水",
      "我家在郊区",
      "我住在国外",
      "我住在家里",
      "我住在车里",
      "我住在路上",
      "我住在市区",
      "我家在一个很安静的地方",
      "I live in a small apartment",
      "I live in the suburbs",
      "I live near the station",
      "I live with my parents",
      "I live in fear",
      "I live in shanghai", // an English place is told by its capital letter or number
      "my home is great",
      "my home is a mess",
      "my home is where the heart is",
      "home is where the heart is",
      "home is lovely",
      "my address is secret",
      "my address is the same as before",
      // a stay, not a home
      "我住在如家酒店",
      "我住在这家宾馆里",
      "我住在朋友的民宿",
      "我住在医院",
      "I live in a hotel",
      "I live at the Hilton Hotel",
      "I live at Smith Hostel",
      // somebody else
      "他家在上海",
      "她住在北京",
      "我朋友住在上海",
      "我朋友家在浦东",
      "我爸住在北京",
      "他们住在上海",
      "my friend lives in Paris",
      "my friend's home is in Paris",
      "he lives in Paris",
      "she lives at 12 Main Street",
      "my parents live in Paris",
      // a guess
      "我大概住在上海",
      "我好像住在上海",
      "我家可能在浦东",
      "I think I live in Paris",
      "I live in Paris, I think",
      "maybe I live in Paris",
      // an example, a quote, a mix with an order
      "比如我家在浦东",
      "如果我家在浦东就好了",
      "if I live in Paris I will walk",
      "假如我住在上海",
      "我住在上海，在北京上班",
      "我住在上海但是我在北京工作",
      "I live in Paris because of work",
      "I live in Paris while my wife is in Rome",
      "我家在世纪大道，不对，在世纪公园",
      "我住在北京，不对，上海",
      "I live in Paris, no wait, in Rome",
      // too short, too long, empty
      "我住在",
      "我家在",
      "我住在a",
      "I live in",
      `我家在${"很长的地址".repeat(30)}`
    ])("does not take %j", (text) => {
      expect(brief(text)).toEqual([]);
    });

    it("keeps the home when only the second half of a sentence is a statement of it", () => {
      expect(brief("我家在浦东，导航回家")).toEqual(["place/home=浦东"]);
      expect(brief("我住在浦东，帮我查一下天气")).toEqual(["place/home=浦东"]);
      expect(brief("I live in Boston, please play some music")).toEqual(["place/home=Boston"]);
    });
  });

  describe("work", () => {
    it.each([
      ["我在腾讯上班", "place/work=腾讯"],
      ["我在腾讯工作", "place/work=腾讯"],
      ["我在张江高科上班", "place/work=张江高科"],
      ["我在浦东软件园工作", "place/work=浦东软件园"],
      ["我现在在上海工作", "place/work=上海"],
      ["我公司在张江", "place/work=张江"],
      ["我公司在张江高科技园区碧波路690号", "place/work=张江高科技园区碧波路690号"],
      ["我们公司在陆家嘴", "place/work=陆家嘴"],
      ["我的公司是腾讯", "place/work=腾讯"],
      ["我的公司在深圳南山", "place/work=深圳南山"],
      ["我公司的地址是科苑路15号", "place/work=科苑路15号"],
      ["我公司地址是科苑路15号", "place/work=科苑路15号"],
      ["我单位在市政府大院", "place/work=市政府大院"],
      ["我的单位在科技路", "place/work=科技路"],
      ["我的工作地址是科苑路15号", "place/work=科苑路15号"],
      ["我公司在开发区", "place/work=开发区"],
      ["我现在在上海工作，我家在浦东", "place/work=上海", "place/home=浦东"],
      ["I work at Google", "place/work=Google"],
      ["I work in Shanghai", "place/work=Shanghai"],
      ["I work at 100 Main Street", "place/work=100 Main Street"],
      ["I currently work at Acme Corp", "place/work=Acme Corp"],
      ["my office is at 5 Oak Ave", "place/work=5 Oak Ave"],
      ["my office is in Midtown", "place/work=Midtown"],
      ["my office is Google", "place/work=Google"],
      ["my work address is 5 Oak Ave", "place/work=5 Oak Ave"],
      ["my work is at 5 Oak Ave", "place/work=5 Oak Ave"],
      ["my office address is 5 Oak Ave", "place/work=5 Oak Ave"],
      ["work is at 5 Oak Ave", "place/work=5 Oak Ave"],
      ["work is in Midtown", "place/work=Midtown"],
      ["I live in Shanghai and work in Beijing", "place/home=Shanghai"]
    ] as Array<[string, ...string[]]>)("takes %j", (text, ...expected) => {
      expect(brief(text)).toEqual(expected);
    });

    it.each([
      "我在哪里上班",
      "我家在吃饭",
      "我家在睡觉",
      "我家在看电视",
      "我家在断网",
      "我家在打架",
      "我家在下雨",
      "我家在吵架",
      "我公司在加班",
      "我们公司在放假",
      "我单位在放假",
      "我住在北京的话",
      "我家地址是保密的",
      "我家地址是秘密",
      "我家地址是不告诉你",
      "我在地铁上班",
      "我在远程上班",
      "我在摸鱼上班",
      "我在手机上工作",
      "I work at 9am",
      "I work at 9 o'clock",
      "我在九点上班",

      "我在腾讯上班吗",
      "我在家上班",
      "我在公司上班",
      "我在这里上班",
      "我在办公室工作",
      "我在开车上班",
      "我在路上上班",
      "我不在腾讯上班",
      "我没在腾讯工作",
      "我以前在腾讯上班",
      "我明天在腾讯上班",
      "我想在腾讯上班",
      "我在腾讯上班了三年",
      "我在腾讯上班，不对，在阿里上班",
      "我公司在招人",
      "我们公司在做人工智能",
      "我们公司在搞活动",
      "我公司在裁员",
      "我公司是做软件的",
      "我公司是一家创业公司",
      "我单位是事业单位",
      "我公司是国企",
      "我公司在哪",
      "我公司在哪里？",
      "我公司在三楼",
      "我公司在这附近",
      "我公司在你家对面",
      "我公司不在张江",
      "我公司以前在张江",
      "他在腾讯上班",
      "我朋友在腾讯上班",
      "他公司在张江",
      "他们公司在张江",
      "我老婆在腾讯上班",
      "I work from home",
      "I work at home",
      "I work in marketing",
      "I work in IT",
      "I work in Sales",
      "I work in finance",
      "I work for Google",
      "I work with computers",
      "I don't work at Google",
      "I used to work at Google",
      "I want to work at Google",
      "I will work at Google",
      "I worked at Google",
      "I work at Google, I think",
      "my work is hard",
      "my work is boring",
      "my work is great",
      "my office is a mess",
      "my office is small",
      "my office is far",
      "where is my office",
      "where do I work",
      "my office is at the same place as before",
      "work is great",
      "work is a bore"
    ])("does not take %j", (text) => {
      expect(brief(text)).toEqual([]);
    });
  });

  describe("a place the user names", () => {
    it.each([
      ["妈妈家的地址是中山路5号", "place/妈妈家=中山路5号"],
      ["妈妈家在中山路5号", "place/妈妈家=中山路5号"],
      ["我妈妈家的地址是中山路5号", "place/妈妈家=中山路5号"],
      ["爸妈家在人民路20号", "place/爸妈家=人民路20号"],
      ["奶奶家的地址是解放路3号", "place/奶奶家=解放路3号"],
      ["健身房的地址是南京路100号", "place/健身房=南京路100号"],
      ["健身房在南京路100号", "place/健身房=南京路100号"],
      ["我的健身房在南京路100号", "place/健身房=南京路100号"],
      ["学校的地址是文化路1号", "place/学校=文化路1号"],
      ["学校在文化路1号", "place/学校=文化路1号"],
      ["老家在湖南长沙", "place/老家=湖南长沙"],
      ["the address of the gym is 5 Park Road", "place/gym=5 Park Road"],
      ["the address of my gym is 5 Park Road", "place/gym=5 Park Road"],
      ["the address of school is 8 Elm Street", "place/school=8 Elm Street"],
      ["the address of mom's place is 3 Lake View", "place/mom's place=3 Lake View"],
      ["my gym is at 5 Park Road", "place/gym=5 Park Road"],
      ["the gym is at 5 Park Road", "place/gym=5 Park Road"],
      ["my school is in Cambridge", "place/school=Cambridge"],
      ["mom's place is at 3 Lake View", "place/mom's place=3 Lake View"],
      ["mom’s house is at 3 Lake View", "place/mom's house=3 Lake View"],
      ["my gym's address is 5 Park Road", "place/gym=5 Park Road"],
      ["my parents' place is at 11 Hill Road", "place/parents' place=11 Hill Road"]
    ] as Array<[string, ...string[]]>)("takes %j", (text, ...expected) => {
      expect(brief(text)).toEqual(expected);
    });

    it.each([
      "健身房在哪",
      "健身房在二楼",
      "健身房在对面",
      "健身房在这里",
      "健身房在小区里面",
      "健身房不在南京路",
      "学校在装修",
      "学校的地址是什么",
      "妈妈家在哪里",
      "妈妈家在哪？",
      "妈妈家以前在中山路",
      "我朋友家在人民路",
      "朋友家的地址是人民路5号",
      "他妈妈家在中山路5号",
      "公园的地址是人民路5号",
      "餐厅的地址是人民路5号",
      "the gym is open",
      "the gym is at the back",
      "the gym is great",
      "my gym is closed",
      "my school is far",
      "where is the gym",
      "the address of the gym is secret",
      "the address of the restaurant is 5 Park Road",
      "his mom's place is at 3 Lake View",
      "my friend's place is at 3 Lake View",
      "the gym isn't at 5 Park Road"
    ])("does not take %j", (text) => {
      expect(brief(text)).toEqual([]);
    });
  });

  describe("a person", () => {
    it.each([
      ["我老婆叫小红", "person/老婆=小红"],
      ["我老婆叫小红。", "person/老婆=小红"],
      ["我妻子叫小红", "person/妻子=小红"],
      ["我老公叫大壮", "person/老公=大壮"],
      ["我女儿叫朵朵", "person/女儿=朵朵"],
      ["我儿子叫乐乐", "person/儿子=乐乐"],
      ["我妈叫李梅", "person/妈=李梅"],
      ["我爸叫王强", "person/爸=王强"],
      ["我妈妈叫李梅", "person/妈妈=李梅"],
      ["我的狗叫旺财", "person/狗=旺财"],
      ["我的猫叫咪咪", "person/猫=咪咪"],
      ["我的狗叫Rex", "person/狗=Rex"],
      ["我老婆的名字是小红", "person/老婆=小红"],
      ["我的老婆名叫小红", "person/老婆=小红"],
      ["我女朋友叫小丽", "person/女朋友=小丽"],
      ["my wife's name is Anna", "person/wife=Anna"],
      ["My wife’s name is Anna", "person/wife=Anna"],
      ["my wife is called Anna", "person/wife=Anna"],
      ["my wife is named Anna", "person/wife=Anna"],
      ["my husband is called Tom", "person/husband=Tom"],
      ["my dog is called Rex", "person/dog=Rex"],
      ["My dog is called Biscuit.", "person/dog=Biscuit"],
      ["my dog's name is Rex", "person/dog=Rex"],
      ["my cat is named Whiskers", "person/cat=Whiskers"],
      ["my son is called Tom", "person/son=Tom"],
      ["my daughter's name is Lily", "person/daughter=Lily"],
      ["my mom's name is Susan", "person/mom=Susan"]
    ] as Array<[string, ...string[]]>)("takes %j", (text, ...expected) => {
      expect(brief(text)).toEqual(expected);
    });

    it.each([
      "我老婆叫什么",
      "我老婆叫什么名字",
      "我老婆叫小红吗",
      "我妈叫我回家",
      "我妈叫我回家吃饭",
      "我爸叫你过去",
      "我老婆叫小红买菜",
      "我老婆叫我去买菜",
      "我老公叫我了",
      "我儿子叫爸爸",
      "我女儿叫妈妈",
      "我老婆是小红",
      "我老婆是医生",
      "我老公是警察",
      "我儿子是小明",
      "我老婆不叫小红",
      "我老婆以前叫小红",
      "我朋友叫小红",
      "我同事叫小红",
      "我邻居叫小红",
      "他老婆叫小红",
      "他妈叫李梅",
      "我的狗叫什么",
      "my son Tom",
      "my son is Tom",
      "my wife is Anna",
      "my wife is a doctor",
      "my wife is called what",
      "my wife is called Anna?",
      "what is my wife's name",
      "my wife's name is not Anna",
      "my friend's name is Anna",
      "my boss is called Anna",
      "his wife's name is Anna",
      "my wife is called anna", // a name after someone's relation must be capitalised
      "my dog is called Rex and he is old"
    ])("does not take %j", (text) => {
      expect(brief(text)).toEqual([]);
    });
  });

  describe("a taste in music", () => {
    it.each([
      ["我喜欢听周杰伦", "preference/music=周杰伦"],
      ["我喜欢听周杰伦的歌", "preference/music=周杰伦的歌"],
      ["我特别喜欢听爵士乐", "preference/music=爵士乐"],
      ["我最喜欢听邓丽君", "preference/music=邓丽君"],
      ["我喜欢听《稻香》", "preference/music=《稻香》"],
      ["I like listening to jazz", "preference/music=jazz"],
      ["I really like listening to Coldplay", "preference/music=Coldplay"],
      ["I love listening to classical music", "preference/music=classical music"],
      ["I enjoy listening to The Beatles", "preference/music=The Beatles"],
      ["my favorite music is jazz", "preference/music=jazz"],
      ["my favourite music is Taylor Swift", "preference/music=Taylor Swift"],
      ["my favorite music genre is blues", "preference/music=blues"]
    ] as Array<[string, ...string[]]>)("takes %j", (text, ...expected) => {
      expect(brief(text)).toEqual(expected);
    });

    it.each([
      "我喜欢听什么",
      "我喜欢听周杰伦吗",
      "我不喜欢听周杰伦",
      "我不太喜欢听周杰伦",
      "我喜欢听音乐",
      "我喜欢听歌",
      "我喜欢听你说话",
      "我喜欢听你唱歌",
      "我喜欢听别人说话",
      "我喜欢听着音乐开车",
      "我喜欢听周杰伦不喜欢听别人",
      "我喜欢听他唠叨",
      "我也喜欢",
      "我喜欢周杰伦",
      "他喜欢听周杰伦",
      "我朋友喜欢听周杰伦",
      "I like jazz",
      "I like listening to music",
      "I like listening to you",
      "I like listening to jazz while riding",
      "I like listening to jazz but not blues",
      "I don't like listening to jazz",
      "I like listening to what?",
      "my favorite music is not jazz",
      "my favorite music is whatever",
      "my favorite music is anything",
      "my favorite music is everything",
      "my favorite music is nothing",
      "my favorite music is idk",

      "my favorite food is pizza",
      "my favorite band is Queen",
      "what is my favorite music",
      "he likes listening to jazz"
    ])("does not take %j", (text) => {
      expect(brief(text)).toEqual([]);
    });
  });

  describe("forgetting", () => {
    it.each([
      ["忘掉我的名字", "forget:name"],
      ["忘记我的名字", "forget:name"],
      ["删掉我的名字", "forget:name"],
      ["删除我的名字", "forget:name"],
      ["忘掉我的名字吧", "forget:name"],
      ["请忘掉我的名字", "forget:name"],
      ["你可以忘掉我的名字", "forget:name"],
      ["把我的名字忘掉", "forget:name"],
      ["别记着我的名字", "forget:name"],
      ["别记我的名字", "forget:name"],
      ["不要记住我的名字", "forget:name"],
      ["忘掉我的姓名", "forget:name"],
      ["忘掉我的家", "forget:place/home"],
      ["忘掉我的家的地址", "forget:place/home"],
      ["忘掉我家的地址", "forget:place/home"],
      ["忘记我的家庭住址", "forget:place/home"],
      ["删掉我的住址", "forget:place/home"],
      ["别记着我家的地址", "forget:place/home"],
      ["忘掉我的公司", "forget:place/work"],
      ["忘掉我的公司地址", "forget:place/work"],
      ["忘掉我的单位", "forget:place/work"],
      ["删掉我的工作地址", "forget:place/work"],
      ["别记我的公司", "forget:place/work"],
      ["忘掉我刚才说的", "forgetLatest"],
      ["忘掉我刚才说的话", "forgetLatest"],
      ["忘记我刚刚说的", "forgetLatest"],
      ["删掉我刚才说的", "forgetLatest"],
      ["别记我刚才说的", "forgetLatest"],
      ["忘掉刚才那句", "forgetLatest"],
      ["忘掉所有", "forgetAll"],
      ["忘掉所有关于我的信息", "forgetAll"],
      ["忘掉关于我的一切", "forgetAll"],
      ["删除关于我的所有信息", "forgetAll"],
      ["忘掉我告诉你的所有事情", "forgetAll"],
      ["forget my name", "forget:name"],
      ["Forget my name.", "forget:name"],
      ["please forget my name", "forget:name"],
      ["can you forget my name", "forget:name"],
      ["can you forget my name?", "forget:name"],
      ["could you please forget my name", "forget:name"],
      ["forget my name please", "forget:name"],
      ["delete my name", "forget:name"],
      ["Max, forget my name", "forget:name"],
      ["forget my home", "forget:place/home"],
      ["forget my home address", "forget:place/home"],
      ["forget my address", "forget:place/home"],
      ["forget where I live", "forget:place/home"],
      ["erase my home address", "forget:place/home"],
      ["forget my work", "forget:place/work"],
      ["forget my work address", "forget:place/work"],
      ["forget my office", "forget:place/work"],
      ["forget where I work", "forget:place/work"],
      ["remove my office address", "forget:place/work"],
      ["forget what I said", "forgetLatest"],
      ["forget what I just said", "forgetLatest"],
      ["forget what I just told you", "forgetLatest"],
      ["forget everything about me", "forgetAll"],
      ["Forget everything about me.", "forgetAll"],
      ["forget everything I told you", "forgetAll"],
      ["forget all my info", "forgetAll"],
      ["delete everything you know about me", "forgetAll"]
    ])("takes %j", (text, expected) => {
      expect(brief(text)).toEqual([expected]);
    });

    it.each([
      "别忘了我的名字",
      "别忘记我的名字",
      "不要忘记我的名字",
      "记得我的名字",
      "你还记得我的名字吗",
      "你忘了我的名字吗",
      "你是不是忘了我的名字",
      "我忘了我的名字",
      "我忘记我的家在哪了",
      "忘掉它",
      "忘掉吧",
      "忘掉这件事",
      "忘掉我的家人",
      "忘掉我的朋友",
      "忘掉我的车",
      "忘掉我的名字和家",
      "忘掉我的电话",
      "忘掉刚才的路线",
      "忘掉所有路线",
      "删除我的账号",
      "forget it",
      "forget that",
      "forget about it",
      "forget my wife",
      "forget my phone number",
      "forget the route",
      "don't forget my name",
      "do not forget my name",
      "do you forget my name",
      "I forgot my name",
      "I forgot where I live",
      "did you forget my name?",
      "why did you forget my home address",
      "remember my name",
      "forgetting my name",
      "forget everything",
      "forget all about it"
    ])("does not take %j", (text) => {
      expect(brief(text)).toEqual([]);
    });
  });

  describe("remember", () => {
    it("reads a clear statement after remember as the statement, not as a note", () => {
      expect(brief("记住我家在浦东")).toEqual(["place/home=浦东"]);
      expect(brief("请记住我叫小明")).toEqual(["name=小明"]);
      expect(brief("Max, remember that my name is Bob")).toEqual(["name=Bob"]);
      expect(brief("please remember I live in Paris")).toEqual(["place/home=Paris"]);
      expect(brief("remember that my dog is called Biscuit")).toEqual(["person/dog=Biscuit"]);
      expect(brief("别忘了我公司在张江")).toEqual(["place/work=张江"]);
    });

    it("leaves what is not a statement to the note", () => {
      expect(brief("记住我的车是蓝色的")).toEqual([]);
      expect(brief("remember that my bike is named Nova")).toEqual([]);
      expect(extractExplicitMemoryFact("remember that my bike is named Nova")).toBe("my bike is named Nova");
      expect(extractExplicitMemoryFact("麦克斯，请记住我的常用目的地是公司")).toBe("我的常用目的地是公司");
      expect(extractExplicitMemoryFact("I rode to work today")).toBe("");
      expect(extractExplicitMemoryFact("")).toBe("");
      expect(extractExplicitMemoryFact(undefined)).toBe("");
      // A thing named with nothing said about it asks Max to keep what it knows: no note.
      for (const bare of [
        "别忘了我的名字",
        "别忘了我家",
        "don't forget my name",
        "remember my address",
        "remember me"
      ]) {
        expect(extractExplicitMemoryFact(bare)).toBe("");
      }
      expect(extractExplicitMemoryFact("别忘了我对花生过敏")).toBe("我对花生过敏");
      expect(extractExplicitMemoryFact("remember my name is spelled with a K")).toBe("my name is spelled with a K");
    });

    it("does not read a question about remembering as a statement", () => {
      expect(brief("你记得我家在哪吗")).toEqual([]);
      expect(brief("do you remember where I live")).toEqual([]);
      expect(brief("记住我家在哪里")).toEqual([]);
    });
  });

  describe("several statements and everything else", () => {
    it("takes each statement of a turn, in order", () => {
      expect(brief("我叫小明，我家在浦东，我在腾讯上班")).toEqual(["name=小明", "place/home=浦东", "place/work=腾讯"]);
      expect(brief("我叫小明。我住在上海。")).toEqual(["name=小明", "place/home=上海"]);
      expect(brief("My name is Bob. I live in Paris. I work at Google.")).toEqual([
        "name=Bob",
        "place/home=Paris",
        "place/work=Google"
      ]);
      expect(brief("我叫小明，你叫什么")).toEqual(["name=小明"]);
      expect(brief("我叫小明，你呢")).toEqual(["name=小明"]);
    });

    it("keeps the user's own words with each change", () => {
      expect(extractProfileStatements("好的，我叫小明，我住在上海。")).toEqual([
        { type: "upsert", kind: "name", value: "小明", said: "我叫小明" },
        { type: "upsert", kind: "place", label: "home", value: "上海", said: "我住在上海" }
      ]);
    });

    it("takes at most a few changes from one turn", () => {
      const many = Array.from({ length: 12 }, (_, index) => `我老婆叫小${"红黄蓝绿紫"[index % 5]}`).join("。");
      expect(extractProfileStatements(many).length).toBeLessThanOrEqual(6);
    });

    it.each([
      "",
      "   ",
      "你好",
      "今天天气怎么样",
      "导航到浦东机场",
      "带我回家",
      "我想回家了",
      "我想回家",
      "我要去公司",
      "去公司",
      "打开手电筒",
      "播放周杰伦的歌",
      "我在开车",
      "我在路上",
      "我在上班",
      "我在公司",
      "我在家",
      "我在家里",
      "我在浦东",
      "我在北京",
      "我今天去了浦东",
      "我喜欢这首歌",
      "我家的狗很可爱",
      "我家很大",
      "我住得很远",
      "我叫的车到了",
      "I want to go home",
      "take me home",
      "navigate to work",
      "I work hard",
      "I live well",
      "I live for the weekend",
      "I like music",
      "my bike is red",
      "my name",
      "name",
      "home",
      "Biscuit"
    ])("takes nothing from %j", (text) => {
      expect(brief(text)).toEqual([]);
    });

    it("takes nothing from what is not text", () => {
      expect(extractProfileStatements(undefined)).toEqual([]);
      expect(extractProfileStatements(null)).toEqual([]);
      expect(extractProfileStatements(42)).toEqual([]);
      expect(extractProfileStatements({ text: "我叫小明" })).toEqual([]);
    });

    it("is not slowed down by a long turn that matches nothing", () => {
      const started = Date.now();
      for (const text of ["我".repeat(500), "，".repeat(500), `${"my name is ".repeat(40)}`, "a, ".repeat(160)]) {
        extractProfileStatements(text);
      }
      expect(Date.now() - started).toBeLessThan(1000);
    });
  });

  describe("place labels", () => {
    it("writes the home and work of every spelling the same way", () => {
      for (const home of ["home", "Home", " HOME ", "家", "我家", "家里", "my home", "my house", "家的地址"]) {
        expect(normalizePlaceLabel(home)).toBe("home");
      }
      for (const work of ["work", "Work", "office", "the office", "公司", "我的公司", "单位", "办公室", "上班"]) {
        expect(normalizePlaceLabel(work)).toBe("work");
      }
    });

    it("keeps a name the user gave, written one way", () => {
      expect(normalizePlaceLabel("Mom's Place")).toBe("mom's place");
      expect(normalizePlaceLabel("Mom’s  Place")).toBe("mom's place");
      expect(normalizePlaceLabel("妈妈家")).toBe("妈妈家");
      expect(normalizePlaceLabel("健身房")).toBe("健身房");
      // "take me to the gym" finds the gym saved from "my gym is at…".
      expect(normalizePlaceLabel("the gym")).toBe("gym");
      expect(normalizePlaceLabel("my gym")).toBe("gym");
      expect(normalizePlaceLabel("the")).toBe("the");
      expect(normalizePlaceLabel(undefined)).toBe("");
      expect(normalizePlaceLabel(7)).toBe("");
    });
  });
});

describe("hostile input cannot stall the relay (CodeQL js/redos)", () => {
  // Each string repeats a piece two overlapping patterns could split many ways; a backtracking
  // regular expression would take exponential time on it. Every case must finish at once.
  it.each([
    ["我叫小明就行" + "了就行".repeat(60) + "!"],
    ["我叫小明就好" + "了就好".repeat(60) + "!"],
    ["我叫小明就可以" + "了就可以".repeat(45) + "!"],
    ["u can " + "just u can ".repeat(40) + "!"],
    ["you can " + "just you can ".repeat(35) + "call"]
  ])("%#", (text) => {
    const started = performance.now();
    extractProfileStatements(text);
    expect(performance.now() - started).toBeLessThan(250);
  });

  it("still strips every polite ending after a name", () => {
    expect(brief("我叫小明就行了")).toEqual(["name=小明"]);
    expect(brief("叫我小红就可以了吧")).toEqual(["name=小红"]);
    expect(brief("我叫阿强了就行啦")).toEqual(["name=阿强"]);
    expect(brief("you can just call me Sam")).toEqual(["name=Sam"]);
    expect(brief("please just call me Sam")).toEqual(["name=Sam"]);
    expect(brief("u can call me Sam")).toEqual(["name=Sam"]);
  });
});
