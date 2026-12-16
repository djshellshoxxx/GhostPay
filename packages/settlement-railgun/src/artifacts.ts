import { rgFail } from './errors.js';
import { BN254_BASE_FIELD, isObj, list } from './util.js';

/**
 * Official RAILGUN V2 circuit artifacts per shape `NNxMM` (nullifiers x commitments):
 * `[canonical vkey digest, raw vkey.json SHA-256, zkey SHA-256, wasm SHA-256]`.
 *
 * - canonical digest: {@link canonicalVkeyDigest} over the vkey.json files fetched from IPFS root
 *   `QmUsmnK4PFc7zDp2cmC4wBZxYLjNyRgWfs5GNcJJ2uLcpU` (shared-models 8.2.3 shape list) by the W1 Sepolia run; the same
 *   digest results for the copies the wallet stored locally (01x02, 02x02), so it does not depend on JSON formatting.
 * - raw vkey SHA-256: equals `verifierParity.shapes[*].vkeySha256` in
 *   `tools/railgun-qualification/sepolia/evidence/sepolia-verification.json` (54/54 also equal the on-chain Sepolia keys).
 * - zkey / wasm SHA-256: `@railgun-community/wallet@11.3.5` `dist/services/artifacts/json/artifact-v2-hashes.json`.
 */
export const OFFICIAL_V2_ARTIFACTS: Readonly<Record<string, readonly [string, string, string, string]>> = Object.freeze({
  '01x01': ['d12f3ca0748879f305a7ec0341b2342fbd6cbf317e3d5bf6820e87e170ffaee0', 'b1295384591b05481ad16d579a64d0d4a4e014e251e90f1027d2bdf2dcc1a8f7', '27443e834f807f0d4ce8a0c2a0e028d1d540cba9c3e4d64b864b367e797215f4', '37a1528543305c64805e3c607940341abf61ba8516f73cfeb625cd09e5bda7a6'],
  '01x02': ['97bfadccdccc03fb76cae2ef0bf64ef363e5b88e8bf756a41a784e296336fe3f', '9369fa6ad3d7a1becf4b10cf4bd6a7eb83725cfb5cf75a08b191c5bc2cd479f4', '8ef8e7abcfb5e60fb593d4d961657465f498435a0835adef05acc09534d7557b', '6ce87ddb4e33cff9564338a8b1f58047b22809e5d198f243c777d1aa4eaaa1e3'],
  '01x03': ['ff8177f24799ca1589e5704bba63b96263e68ee432e56e129bae38c8ed6c09aa', '649561f264ee8dc6cfbf78a989d2978d848f6a5c730bb1817659edfa54266130', '477aeca6a8ed3706f572bce0e99a7054e700a4e3c2ee4499d7013a4d7770e0d0', '72e55865fccca077f443bae9f1e6762a156ea478a137efc1324fb79153050276'],
  '01x04': ['c7d856295674cff769f23d55e573cd8090d2a4d7dc70d3b8215a5cbd521e7344', '40bb37d320a83cd6302ebef5c8f10cfc35159e7c51e0c0bd173769a72df35d14', '46921a91d64dcb30da04076dbe699f290e8fd97591b5d05b6ea6f5d46560924a', 'c323cab25ba5de4d7b1176e1a58681bab01567554746b923741ffc64d94ef6c4'],
  '01x05': ['f1fcac0d614a28aa6ce6e1c4eec83c2d2c25f213aa17d72e221c88921e11863e', 'db83c43ecd330334f556cf793b55969741944e361d52984f5f2034695e6f0b2c', '93bcd05fa6dfe25d4e80d7231923f3c4498c1a888e5a71d98e60a072e7700329', 'f94e898fc09554fc813c74d5420d55e9835ca4e18c5484ad881efed3c0e0a8dc'],
  '01x10': ['7fe37da6a8cdf4dbf7f33c6ed1e85fa7cc58e95ed9c2a85592bd99c46ffb0acc', '8014f94afc2d3ed26e2ac589ac9ab02da91a18d9d9341851e6add04d0759428a', '71b55ece7d6c236d4a663734906162055f87c574e8588b42c14ba924f5a83a45', '98993b0133e8ed4d760b810646e96b961691b49d902c23a0c7f1cd9128c0a414'],
  '01x13': ['5056e15ad434d42651a4302308cb4a1a3716268b2e87d8e01fd97488d8fcf3b1', '3f2f3aebc87c8d559ae628810fad851b6be64936e37c29f29cab53af31a0d1a3', '88ad423be3f359e1fd6d27d6b9a407069e4409bebac24c023f9d3636b6ba29e2', 'f48b69260800084cb0e89c03fb2224edc83b344ccb4aff84798b37228e1de01f'],
  '02x01': ['7b6cb1de46054d9d8b2d9f746a20e9ab345a22e7a0a660a2228d3d53267757e9', 'a6f742faf9e279b70d7c92fc4346fe97c4f68e26ba5e7d613077e8f9f0704dc7', '46c11ebba432fce6b8d942c68e665a1b082e1896d9612cf8e632b5ffd763e4fc', '4a3834b734981268ac8666fed811f89d9c6c318f01a57b391ba7a21ce59314b5'],
  '02x02': ['a273797e2719830c569932a052cdbfb982c07e1adfd4624043581e6c3636640f', '27ac4fc50fde0ca2dc62046f5f38715b6094676bcdbe4e2987875aba65cac620', '47c279ec3fcc8bdcc7a2fb80078e38ba8ca3a7bbaa608967c3c3af82f1d454e5', '8595023762a3067b70960be81e1a983c1630c9900d4caef3d608b9d849568829'],
  '02x03': ['78ae37c5bbeed0e4d9d2a4706676a8798c4fe8f4b58abe3d4819bb386baf4955', '2c9162607a77773b5d030012bf0d87eecf27201ad8f2f0a319a7c1661df2fb71', '75611fffbc675993e55964404136df2a4e59821b40103ebe7afafc6c76863d11', '20ab2f0987f94b6e959fcf11c9d37415c98848acd6a900a0ca75768db3938afa'],
  '02x04': ['cc19721d42656ac0bc2f9fa35f63aa1dd6404bb55242071726fe95c3f8acd154', 'a339431ed51ecb1091a7b0f9463f9dfa43e341c48438b52eefa70a805e2d4153', '722f4f9815e167d1db98cf0d47e28e75bd93c69a3321570cd27a35f567d53c65', '43abfd2446bfe5abf756b4db5eefe846cb19c23238e440b768b648d2ac8b000a'],
  '02x05': ['c7ec55854f9c820377e728b47d1113fc921bc750c0a56aa521071722bd1ea143', '269566359b464db7fcfe8f0bd9b8770c4df014bbd50b91e449c1b06974bb015f', '53431bf8106d919befb0e3294c3dbcb4e982553637602c57af77a038059ec3c8', 'f4e018996036e04ed4d1c3704eaa9ea1b12bd166698439239e5d01d760aaad5c'],
  '03x01': ['9b4610f60c962b15cae6b381e9a83b84b17319cf2630b6fb4fb437737eaf569a', '8b3d2ac067b17a39e15d01dda64c7475d7ad4f8b6415d7ddbed7a4ba59fe5d75', '8c77cf004883d3f3b8ac236d1d4893bc3ce2b5f14f280efa67a3a875387426db', 'd4fee72ffd4d44e3de711330d55def396cb1dc97fd398278bf0e4276bec2937a'],
  '03x02': ['0812317012d128d911f61b88ee034bdd884c1b77acae4af4bf2b8cf7dc9ceaa4', '7bad88c95fd760225e454750f51e82cbea46a6deae7f88fadd4cf9c13e7c1720', '9072c04e553fb2ec060362c533a590d1037e387017c8bb004da8e18c97676014', '0a2f0c62013e02a9ef3a7dc08d0f470bd45a812fea598f3f9ced7b0612b85445'],
  '03x03': ['266862aa5b305e3532b6c69c262905a440fd84add61cf80e5b34cd257cddac4d', 'a787e8353d148e290fe4e1b4037e45a0ecaccf91ffbdd3fabe17a1d5126dbb3e', 'e008d46ba4a249ba79727417b314cf8a4bd4d1cb400468437f791cd8da4410de', '6ee412340538ddafb422906711c2fdcc4bf8e945c525e336bd54d093820f9922'],
  '03x04': ['03e113a296a8b85dfac87bb3cb621afc22ed4f9abe3cc26e6a207f82c9b8b752', 'f2b1680c26e1e93c29493d52c794a2bf3ed24ab1307a64221e097f8da05b09e7', 'dc384fa055dca7f849a04612eae18b8568350d3b053a9cabfedb3d514205a415', 'be6075decdb94f946d1aa080efbbad7ee66b9706d89683d3b1fdd940c8b1a968'],
  '03x05': ['170511a915d3f6d607a724327aeb66f522205faa55080b6e1d91d6c12a0f4f63', '092b973a3f6980150af143fbc0d573881726374a9d1368109984773304d7af06', '4b6bb22fd5de58e2b28fe41f3df44edb6fdf21e0ee1fb49bdf4e17a2a045811a', 'a7889ce37f1a140619529342c326083581fb4901e6f945c313fb4e50603831ae'],
  '04x01': ['cb16880d3a905331f664c044aa5983601d95567157042aead579cd2f991b9f6d', '811185917141e500f7e3ee456c15c94f9be13c53c8987aff809201ed089ebb86', '3ea00402f95af96e240aa140bc4b2da36db06e5b9f38b900516986c9cd9e2c59', '958b165b0bb77a99969e6ddd1cea33545947d9eb1611f21e6914426f12f3103f'],
  '04x02': ['237d7b2f64a1ee5390184f13a14be358d070c3bc16a62b35d6c9423a83ec2d26', '385e37c33566a6e069c3b87f5966c73894a26b14e965c71a4ebaadb2e0c4bf95', 'ad24742cead12908b2b85c339e512a13c9c3771effe8de40a5e22d1246e18ea7', '178670d52df7bed4f267ea4ec3fb0b954738e3a6f10653787052f2bf01afc66d'],
  '04x03': ['f692e462c753cf7e6ddf84b60f8ad8f866b49d6216b4a8af8b278f55011a5bca', '9a4d94af24ecaabb86af3c9347af5786b603df0ef75fd747d8f85a2674d066a2', '5c6c5d8d61440a4e5e32113782efd1ea951edfb4d3419c4e43718afcfc248a48', 'cdb8b87485cc1e5676663b805e132f276fe9678f84962c6e6543b34687437bd2'],
  '04x04': ['a71d5927f160e937daadce8fbd9c1fffd8f98dac54a8e56dcccace6711324628', '578118beb0c15cf34c41b937d811e556860709f06d2b0e33f69b5d51f27198c8', 'a1f73acacb9bafe403a0e45ff494c3db7769017f886eb8d9520fc6b91cea6f02', '8bc84ad28a2e0a50c0b5424858662a8a244334af8a3a6f3b7dc34bc43c2322a4'],
  '04x05': ['f647fd79f9b982b0735b5dc5b6beb2a03b3a1703ef23a9641d43ebfa403de8f9', '0920444db58d4df09e23903d5369380c944f2d0d0862f3aab8cff67a50b4c7d9', 'efe9c1379d92cbfbf1e5bceb75f8f3b947391f3a9a818095a44cec0678e6c23c', '5705806df0445b52cbb8917bef78bc8d992c1aa00f769f43427542588c15672c'],
  '05x01': ['a2334248c727b8b09145366c3cd01c4501db97fac3b06db219282f41cc1c23d0', 'bc8730f3d3a84e8484fb2267dc507f9e57891cd593f8e0df271863e8cbb552ec', 'bd2b5ec94eeec5a211e047b7d40fd5054a0526d677718ba95698f62bc4850d2b', '0e06d72c5bbde617feb40224b09524546d54ed0fd4f28223ca04ca066a8a82e3'],
  '05x02': ['22dfcd0b2e9e108992522b3ece9227a846d696e0b237f00872419e55b40cb63a', 'a581b737bd430abfb9bafdd5ba1856bf6d13e90ed30379d5043c3376b342b940', '805e79a9189e5e8207aaee539cd2ef734596b9db0a8071a99a701f6482e2502a', '55a16e1176f8baae96125335fab64adbbe13fc5ea8190fb07a0c424f28ef7397'],
  '05x03': ['af1acb4347a6e9e39d367d7a99295639bca8e6d209c2e50d26f4fd76724a7a7f', '495cfc940fc0fdfdfa741037f78d65475ac031dcd8e2adf616f2b741c5f5244c', '83370aa6aff6ae16f1a2675eef41555748c99bdc6b1a8f2974e4d849633b6cd9', '5fce9eabbdf5412ae58d87af2807965834ff8ac6b4b5317f8f01c100e5a81429'],
  '05x04': ['098bccd5f6439fe07c1c2cce33855a0beaf066cbccaa99478229810842e1cc6f', '95bab966caee1b0373b065074110b77a1ddb19880ba72a000177c6dc475ee9a3', '03f0572e0011d292709017d152ba1b3ae069ba294737543b99ca6e165d47e0b0', '40612e442f19a487436841b1f43cadc3ecd202c56e8ffd4c159a96ad0f9e5bdf'],
  '05x05': ['770bdc3e3060feef143695a546a69f193a7fd46e67b03ed528a1575064dd582c', '0f50df11edddc3d5f89248cb9c8b0b4df6ed523adc9d1db85445cdc37698cb7c', '3aeda28fcd2060e40a90fbb31898b433f17fc846fce6d6ae895673ca28a46cad', 'fd1b9fff01995bbcfc67aed291cc2d3cb8775c1f9d5430c80d42ea1a5fceaabf'],
  '06x01': ['579b726ccd67cfc2941f585c67a845cfb8ab83f126ad9d1c996c77eb9a4f1134', 'fbb037c8313779b10f89f9ab0e49407644f18342ed05c55f1a78609f149a689f', '7947a892bcd70fd90c25f2fdc0d9746478afc02ef821367053e0c97499a36955', '2fcf87ca5161a9c34d04c9e8e7044f30cc621055b392e979a713e94d33667516'],
  '06x02': ['94e07ae2539aa607e23da8f4d082cde9075cf03c9317dc1eb98c574d3d0b9da8', 'cd5a8102fb84f32bbf4e2a34dae0168a5e5a4d10976d2a0f45b8730abc9772a2', 'dbcc2ff8ea61155e5aaedaf3d58fe2806ccbe220c66d6cf329d55f401f25de2b', 'e7d40558b59b59d605aa7295241da82a60e7f8074f46f2ef6fc0b74d5e3bb06a'],
  '06x03': ['c74ac9eefef05d4a8727d116a1e3f5de5781fb0b60f5d9c628bae7b4bc5086e7', 'e838f9e54c9193cffe2e5e12cdcc55c820e34eafa7d7cd9bd0c2507fc44cccf4', '0b696aa4b265abf2c1826b319fd96a901bc56f3bc9e9d77717fd3ba3cd1e6fdc', 'b0c2130ee0e1467daa06aaa440bd402b304e2fe2054c0bcbf03aa765a61c0e6e'],
  '06x04': ['f1e6a508d6dcc30e43141fe419b51ea28602ac3a04678ad943e19b31b4c3361a', 'c6814cc667bfe9f0749848a034afa559ab459fb64747be722b34c7eafa03c5cf', 'a624c1fef05f5e17dcff237e9b3428b0a253cd3fcb66b8e1c52c863676d1e27d', 'fe890113b3de4bfd3ad383ab89070efb978c779de4e894503d923841d8486749'],
  '06x05': ['5d77f76b7ab7b2ee15797a67d2c6f34901e7153442e5c74460237346db51c540', 'c5fb91369a17ea5ba15bd66f22b31e5fc09a8fd55be0f6f680f5f2322430d3fc', '9ee9b565517e1413d0ee05f9d31333b93b4927475da9042960dd207c8640f462', '3121d0e9c95034039ec6df77abe87bb7e4faf73e25295689e8f8833b0401f196'],
  '07x01': ['df2730a13c7af1176c3095170b4ade0584a8405c0874469e37aa8e36182192f7', '293ed8cb27f4f6a6e26e38dcafc0fdefb8c2f66dacdc4bbbf9596fce5a6dc001', '2f58289249a99945bbe5ca7e442bc7b2da5fa09131839f3368d05f2d4765aff3', '9db60dd6f672e838826550a3fcd5b44a64e2df427349964b561f73fe1793a4a9'],
  '07x02': ['71533a2fec70dfe4ad6d8477dac722cdf9e7410817da1a7ea567b48915c840ee', 'f55ff8ffa93d3a81884ae6f3fc8be9e6b02fb7603bc455b5ddabfd957fdef372', '0d3acf8c8181b064a2f309e0cbf90e5d4f8d374bebbaeeaeb55c746ac56fb8b5', '7a8bc25404782501d61b7ea84dc103289930da990de9b5f469ca08756c47003c'],
  '07x03': ['62298e44063028a32298bba6273dc7a6b9b3d287103806433be8ae9d1fb72dc3', '58d0bd28f567d26467089454da760760fc3c1f871f574dd2bacd290cf06193b4', 'b54ad3b22009c28bb247f7d524096f1dec32fb906cfd0e5ac65a166db7cd6972', '16279ec5785dd21c61553cc6c83abf8f4270bae38b8b9124151688d4d9003d63'],
  '07x04': ['a66fff89d3f5a55bbed240cd1ed55e0b24a59140f3039972e6d1710edaa71887', '135325f29a6680ac869e4fbcce10f69f5c0f24262a8493f4a33658932be8e674', 'b4073afc58d2ed0a47c75796c28a6a1c110ed934e9e18fccdef76d13856863f8', '63b4c4b4cdc0761bb8ed9f587aa6d4827dd14fb22b80cc5e91bd2b36786fbd8d'],
  '07x05': ['165dc0004888ea0e47ebc063c94be369a3d2dfc66c6b19feebdcab940bdf4a75', 'b0b09a1ee425f83707112fd38efc1c8388230a5004af6ba64d58fa9630d7829b', '490b596b4a7008747ee6a516d53cd804744985cbfcbcf6d9f55187bf3de2d885', '11f2f136993f74e0af299e5fdbe8515a6c5eae4935515616620652e2c63a4c6b'],
  '08x01': ['3478473f7a378a4fb22c0e16ea8473f26a9c8260959250a820d1234b0cdefaa7', '326ba474e36fbe2163953a07a605477d32d4d81061591170d46cc6df584d3c8a', '1e649f31fa2b882971d550a070671b365c72646ee560f761187e5a059c68b951', 'af1a075854cbefe2766553d6183972aca86395658f549c84569109dccb220a4d'],
  '08x02': ['b793fd94ce3589170172daf9153de25dd9aa6dae1227cff8c9078d98c75c5801', 'b2f87123ffd7bc4e6ee56b6d412a64d05b7baed6192b6f5bcdb9b7805add342d', '506ffd56d88ad9061efbe18fa8d39fec42076289e733a3a9bbf58ec9f237a9c5', '018f529c3bd3c365ab4dad7fc0f87935e8a4184d211efd2ee121b53f89d3b406'],
  '08x03': ['291d7bd2444f3f4f2733d038497b2c1042b4d38994d56b4f2e3e048bc0e29aa9', '13542d24c7e3849a76873af65dd53c1718dfe0a0a05d1294dc32f22687ac98e0', 'a4707623598f4ab9123bc11cd4a0626a454f175a13e88c7d7c926381c8f180b5', '24db86144ccd6cbac570b83568f229acdf52dacaf56de5789a2fa12e82f45e00'],
  '08x04': ['9953d0b86d5b3a81c4c926c79fa2a06e927305798788d712c3fb13e99087049b', 'a401bb5a10877224fa541cee7e80e2c665379cbea4d5cc9b17a1d254819808b9', 'b51670e09a26477cd89ed089ad9fd9b4c1d6397d34ae80e97d95c295aeb6e523', '082f4153e993d1b7d7dac8fbbd58aab2104c89683262933b52f3ef8f0f132ef7'],
  '08x05': ['1dbde567ff843fe99980feb109a598e1763c2a9331573ad7badc94f6b14232d2', '3293783fd0adb8d30e8213d7c9c30ba7bd05bbbb18a66bb19d7c39993e07b862', '14012384e4441a41a2f9d0de22a062fa21636530a8a7367d5ec60505d63377b1', '0c7e44a903c95404c762a3f4b0c02d67e6542ce61b0763d6ee1f921f1c2e403a'],
  '09x01': ['d3dacc42b5ddf281ed0c7330f35c1882ecb96325c26efdd9d9bd62f736efabac', '7b165df34e81c14689dca7a790dbf2482ba31273cfaa5d0bb2e376cc52ae4e9f', '5eae86ff543bb6e032efc67890ffc3ec1297f3f5bd1fea52e44eca57e97a1b7f', '16bca0dcc0be90d09dc455c94d4436b94fe82d9158dca812221bad9d190a0a10'],
  '09x02': ['d84ade88881fbc162cf9e32e8a5beea6206f5777c58b251b2e7d95b82695975d', 'd61f95ce784d22873843fd40e75ae8b20f74778ecd525300f59b020ddbb0199f', '5c24ea9ecd19cd6c6c0a2f66169f53656df562025b28c4a308e324e7e9670ad0', 'cb3425f3416350473ed5c5dcba679f8fcb549958e186c04634f04943b6688abe'],
  '09x03': ['72de00221ceda30befe25f9b142356a7ab6f792ad5980a68534e159dde6ee820', 'f9043c0e23d8ada2f28fdfe97d5ebe4e0ccbcdfada595bcfc5a69e36f7a32742', '02a62fc89b07f81b745b3c0d64b461c4a57e0fdfee2aa1fd9bd0004e83a7cf6f', '43cb8f45d0429dcafa3494ad92402fef89142ae5171ba49f97e85f9426e4de1c'],
  '09x04': ['c4fc0322b65af4c732ed7b4dd8a6bf39dda1d24b99e0f7f35b8f806475be437e', 'a712cd1991aa03fcd321e0c62f966032c03e748a21fe4902e477762029e737bd', '46e430b8203056afe8644c180e35ef8812e3ec6ce1e80a7c0282f173aec0d3a4', 'c84459a49f79b01d0ef6612fba2d682c7644253e1132c66f197d57ac339b2c77'],
  '09x05': ['dd8cd707bacd6d9fd836078a83d70a750ef5211ad917e2712d89603ed51302fe', 'aed3bfebc6c511e80ed52459668446fcca1e187fad8fd2c0496cbd2ff1bdf26f', '4df6cfbd71564de7ae62a0e7c79bb7fa1ba262bfdd16122e12e7bbfa2bc4009c', '44a58fc6cecf37857ad55814cc01e940cdca90a0a559c7115ed86f569acce388'],
  '10x01': ['8a941955c89be0910a7579c15801222db4d5b68d051482267f9f02e771c6813f', 'f2068a50c9528337c917ed1acfcaf685c1b7164bf65ae35be01f0db7eb8025e2', '55468ad021b3d7d52d59d97fafa61d6571d7577a55b13d4a49296e1616ad4251', '173ea2e13d9559189e783e8bc0665e503f4492b8c3dc26e5908eb24ecca611db'],
  '10x02': ['26bf11bf2e067f9a29a4d4495be3f29aa9dffdc737ae954e02202157214f1e32', 'e81cf9c9f52e750edeb0f5cc2d0e7096ba3f010213940b74918919f67376fee2', '0437be289032c5676c6f2a95b1ea16f7b8eb2c2c062feac841bdc41b47f7ae3c', '10dfd2cc04a78db4d20c1c16a4bcebad59932c58937d24060a76f91fd2fbc984'],
  '10x03': ['dc0270cf23431d9c712cd3b35a88173da12024ace08c83364fcabe92de850948', '478a197978c1c0f2490927ebe1705d7ccadb8ae1c51373250bd393381050dcd0', '30f3d3d33e66f618ea3f67152c15c3bfc09861e68b8b65206ef072c57bdd1c2f', '10d98876372c4e49dcc1e5a9b1ece74999c774103e9bfd561884f5821810c1b6'],
  '10x04': ['036002c2440a4b9a89c680262e733a2d333760fe34ee18bc2144b8c7e92392a3', 'e8a02707a9780415a9777d60525e77b6c08e1f31e2123bfbf21e0b651f65a105', '77be5fb7669f7b9cf968c3b8336c714aabdb39025a2ec2978897a67e246ba868', '974e79e28b008e5ad5d03ba1dcb0696029d41d51638c0bc01cd85731d4747d82'],
  '11x01': ['2f1e5e3c33307b0db72dedc2c5d79ba4fa6328bec3933331bbaae083b9e73562', '6d25684afa7488c7b88d2a7c490655d0317ca4b28eb4a4b97799df6232baeadd', '57a57c5e8b1fa8b02db7475773be97e2550a127dec2adf084ac6b71cc8749cad', '17db7acd8e85745163dce5a0929cdae4033bf6562903b78c6755a980b6d92603'],
  '12x01': ['8c652f68249aad209d15746581033500a629369f5b461cc2603809893d35ae7a', 'c3e00024cc2516a66acd23c75207372b99ac9f91d45ddb7bfd68ce78dd32c32d', 'c2436caddcda1106b1ea87d6c359607287c206f42b4587496d814132d24b71cd', 'e72658fb472df7dc869c8826aca727b22ee618422b129121f198c5d7698a6e25'],
  '13x01': ['98dcf804b4a3791e9a1f08c7b08f9f59086a3da6bb09286e76aa2efccc582e91', '39ba6f3f24b94abcbd950e2a42cb3ce59c79c346b5c466cc477d6a4f730eb5a6', 'dd108db827f866d52e43f2b87150c87ec52c01d1ab7e95fd3ae5fb0753c376bb', 'd527a07628c3a79b600f9d04965af8b71503dceea09588d5bf83a13e134361b2'],
});

export interface ArtifactPin {
  /** `sha256:` + 64 hex, see {@link canonicalVkeyDigest}. */
  readonly vkeyDigest: string;
  readonly zkeySha256: string;
  readonly wasmSha256: string;
}

/** Pins for every official shape, in the form a {@link RailgunDeployment} uses. */
export function officialArtifactPins(): Readonly<Record<string, ArtifactPin>> {
  return Object.freeze(Object.fromEntries(Object.entries(OFFICIAL_V2_ARTIFACTS).map(([shape, [vkey, , zkey, wasm]]) => [
    shape, Object.freeze({ vkeyDigest: `sha256:${vkey}`, zkeySha256: zkey, wasmSha256: wasm }),
  ])));
}

type G1 = readonly [string, string];
type G2 = readonly [readonly [string, string], readonly [string, string]];

/** Normalized snarkjs Groth16 verification key: affine coordinates as decimal strings, nothing else. */
export interface Groth16VerificationKey {
  readonly protocol: 'groth16';
  readonly curve: 'bn128';
  readonly nPublic: number;
  readonly vk_alpha_1: readonly [string, string, '1'];
  readonly vk_beta_2: readonly [readonly [string, string], readonly [string, string], readonly ['1', '0']];
  readonly vk_gamma_2: readonly [readonly [string, string], readonly [string, string], readonly ['1', '0']];
  readonly vk_delta_2: readonly [readonly [string, string], readonly [string, string], readonly ['1', '0']];
  readonly IC: readonly (readonly [string, string, '1'])[];
}

const coord = (v: unknown): string => {
  if (typeof v !== 'string' || !/^(0|[1-9][0-9]{0,77})$/.test(v) || BigInt(v) >= BN254_BASE_FIELD) return rgFail('VKEY_MISMATCH', 'vkey coordinate is not a canonical field element');
  return v;
};
const g1 = (v: unknown): G1 => {
  const a = list(v, 3, 'VKEY_MISMATCH', 'vkey G1 point');
  if (a.length !== 3 || a[2] !== '1') rgFail('VKEY_MISMATCH', 'vkey G1 point must be affine');
  return [coord(a[0]), coord(a[1])];
};
const g2 = (v: unknown): G2 => {
  const a = list(v, 3, 'VKEY_MISMATCH', 'vkey G2 point');
  const z = list(a[2], 2, 'VKEY_MISMATCH', 'vkey G2 z');
  if (a.length !== 3 || z.length !== 2 || z[0] !== '1' || z[1] !== '0') rgFail('VKEY_MISMATCH', 'vkey G2 point must be affine');
  const pair = (p: unknown): readonly [string, string] => {
    const q = list(p, 2, 'VKEY_MISMATCH', 'vkey Fp2');
    if (q.length !== 2) rgFail('VKEY_MISMATCH', 'vkey Fp2 element');
    return [coord(q[0]), coord(q[1])];
  };
  return [pair(a[0]), pair(a[1])];
};

/**
 * Validates and normalizes an UNTRUSTED vkey for `nPublic` public inputs. Extra fields (for example
 * `vk_alphabeta_12`) are dropped so nothing unpinned reaches the verifier.
 * @throws RailgunSettlementError VKEY_MISMATCH.
 */
export function normalizeVkey(raw: unknown, nPublic: number): Groth16VerificationKey {
  if (!isObj(raw) || raw['protocol'] !== 'groth16' || raw['curve'] !== 'bn128' || raw['nPublic'] !== nPublic) return rgFail('VKEY_MISMATCH', 'vkey is not a bn128 groth16 key for this shape');
  const ic = list(raw['IC'], 64, 'VKEY_MISMATCH', 'vkey IC');
  if (ic.length !== nPublic + 1) rgFail('VKEY_MISMATCH', 'vkey IC length does not match the shape');
  const a = g1(raw['vk_alpha_1']);
  const two = (p: G2) => [p[0], p[1], ['1', '0']] as const;
  return Object.freeze({
    protocol: 'groth16', curve: 'bn128', nPublic,
    vk_alpha_1: [a[0], a[1], '1'] as const, vk_beta_2: two(g2(raw['vk_beta_2'])), vk_gamma_2: two(g2(raw['vk_gamma_2'])), vk_delta_2: two(g2(raw['vk_delta_2'])),
    IC: ic.map((p) => {
      const q = g1(p);
      return [q[0], q[1], '1'] as const;
    }),
  });
}

/**
 * Canonical encoding v1: UTF-8 of `JSON.stringify(["railgun.groth16-vkey/v1", protocol, curve, nPublic, alpha1[x,y],
 * beta2[[x0,x1],[y0,y1]], gamma2, delta2, IC[[x,y],...]])`, decimal strings, snarkjs coordinate order.
 */
export function canonicalVkeyEncoding(vk: Groth16VerificationKey): Uint8Array {
  const p2 = (p: Groth16VerificationKey['vk_beta_2']): G2 => [p[0], p[1]];
  return new TextEncoder().encode(JSON.stringify([
    'railgun.groth16-vkey/v1', vk.protocol, vk.curve, String(vk.nPublic), [vk.vk_alpha_1[0], vk.vk_alpha_1[1]],
    p2(vk.vk_beta_2), p2(vk.vk_gamma_2), p2(vk.vk_delta_2), vk.IC.map((p) => [p[0], p[1]]),
  ]));
}

/** Structural subset of `SubtleCrypto` (WebCrypto SHA-256 only; no other hashing here). */
export interface Sha256Port {
  digest(algorithm: 'SHA-256', data: Uint8Array): Promise<ArrayBuffer>;
}
const defaultSubtle = (): Sha256Port | null => (globalThis.crypto?.subtle as Sha256Port | undefined) ?? null;

/** `sha256:` + hex of SHA-256 over {@link canonicalVkeyEncoding}. */
export async function canonicalVkeyDigest(vk: Groth16VerificationKey, subtle: Sha256Port | null = defaultSubtle()): Promise<string> {
  if (subtle === null) return rgFail('VKEY_MISMATCH', 'WebCrypto SHA-256 is unavailable');
  const out = new Uint8Array(await subtle.digest('SHA-256', canonicalVkeyEncoding(vk)));
  return `sha256:${Array.from(out, (b) => b.toString(16).padStart(2, '0')).join('')}`;
}

/** On-chain `Verifier.getVerificationKey` result (EIP-197 Fp2 order: imaginary part first). */
export interface OnChainVerifyingKey {
  readonly alpha1: { readonly x: bigint; readonly y: bigint };
  readonly beta2: { readonly x: readonly bigint[]; readonly y: readonly bigint[] };
  readonly gamma2: { readonly x: readonly bigint[]; readonly y: readonly bigint[] };
  readonly delta2: { readonly x: readonly bigint[]; readonly y: readonly bigint[] };
  readonly ic: readonly { readonly x: bigint; readonly y: bigint }[];
}

/**
 * Whether the contract stores exactly this key. Upstream `helpers/logic/artifacts.ts formatVKey` swaps each Fp2 pair
 * (`x: [p[0][1], p[0][0]]`), so the on-chain G2 coordinates are compared swapped.
 */
export function vkeyEqualsOnChain(vk: Groth16VerificationKey, on: OnChainVerifyingKey): boolean {
  const e = (a: bigint | undefined, b: string): boolean => a === BigInt(b);
  const g2eq = (o: OnChainVerifyingKey['beta2'], p: Groth16VerificationKey['vk_beta_2']): boolean =>
    o.x.length === 2 && o.y.length === 2 && e(o.x[0], p[0][1]) && e(o.x[1], p[0][0]) && e(o.y[0], p[1][1]) && e(o.y[1], p[1][0]);
  return e(on.alpha1.x, vk.vk_alpha_1[0]) && e(on.alpha1.y, vk.vk_alpha_1[1]) && g2eq(on.beta2, vk.vk_beta_2) && g2eq(on.gamma2, vk.vk_gamma_2) &&
    g2eq(on.delta2, vk.vk_delta_2) && on.ic.length === vk.IC.length && on.ic.every((p, i) => {
      const q = vk.IC[i];
      return q !== undefined && e(p.x, q[0]) && e(p.y, q[1]);
    });
}
