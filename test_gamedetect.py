# -*- coding: utf-8 -*-
"""gamedetect 单测：来源解析、判定优先级、配置合并。

不依赖这台机器上装了什么 —— 假 VDF / 假 Epic 清单 / 临时目录树，跑在哪台机器
结果都一样。
"""

import json
import os
import tempfile
import unittest
from unittest import mock

import gamedetect as gd


class TestVdfParsing(unittest.TestCase):
    """Steam 的 libraryfolders.vdf 只有三个键有用，但反斜杠是转义的，容易解析错。"""

    SAMPLE = r'''
"libraryfolders"
{
	"0"
	{
		"path"		"C:\\Program Files (x86)\\Steam"
		"label"		""
	}
	"1"
	{
		"path"		"D:\\SteamLibrary"
		"apps"
		{
			"730"		"71579838838"
		}
	}
}
'''

    def test_paths_unescaped(self):
        paths = gd._vdf_values(self.SAMPLE, "path")
        self.assertEqual(paths, [r"C:\Program Files (x86)\Steam", r"D:\SteamLibrary"])

    def test_other_keys_ignored(self):
        # apps 段里的数字不该被当成 path
        self.assertEqual(len(gd._vdf_values(self.SAMPLE, "path")), 2)
        self.assertEqual(gd._vdf_values(self.SAMPLE, "name"), [])

    def test_acf_name_and_installdir(self):
        acf = r'''
"AppState"
{
	"appid"		"108600"
	"name"		"Project Zomboid"
	"installdir"		"ProjectZomboid"
}
'''
        self.assertEqual(gd._vdf_values(acf, "name"), ["Project Zomboid"])
        self.assertEqual(gd._vdf_values(acf, "installdir"), ["ProjectZomboid"])


class TestEpicManifest(unittest.TestCase):
    def test_reads_displayname_and_location(self):
        with tempfile.TemporaryDirectory() as tmp:
            game_dir = os.path.join(tmp, "SomeGame")
            os.makedirs(game_dir)
            manifests = os.path.join(tmp, "Epic", "EpicGamesLauncher", "Data", "Manifests")
            os.makedirs(manifests)
            with open(os.path.join(manifests, "x.item"), "w", encoding="utf-8") as f:
                json.dump({"DisplayName": "Some Game", "InstallLocation": game_dir}, f)
            with mock.patch.dict(os.environ, {"ProgramData": tmp}):
                got = gd.from_epic()
            self.assertEqual(got, [(game_dir, "Some Game")])

    def test_broken_json_skipped(self):
        with tempfile.TemporaryDirectory() as tmp:
            manifests = os.path.join(tmp, "Epic", "EpicGamesLauncher", "Data", "Manifests")
            os.makedirs(manifests)
            with open(os.path.join(manifests, "bad.item"), "w", encoding="utf-8") as f:
                f.write("{ not json")
            with mock.patch.dict(os.environ, {"ProgramData": tmp}):
                self.assertEqual(gd.from_epic(), [])


class TestIterExes(unittest.TestCase):
    def _tree(self, tmp):
        # 游戏本体
        os.makedirs(os.path.join(tmp, "bin", "win64"))
        open(os.path.join(tmp, "Game.exe"), "w").close()
        open(os.path.join(tmp, "bin", "win64", "Game-Win64-Shipping.exe"), "w").close()
        # 目录深度 4：超出 MAX_EXE_DEPTH，不该被枚举
        # （深度 3 是必须覆盖的：虚幻游戏常见 Game\Binaries\Win64\xxx.exe）
        os.makedirs(os.path.join(tmp, "a", "b", "c", "d"))
        open(os.path.join(tmp, "a", "b", "c", "d", "TooDeep.exe"), "w").close()
        os.makedirs(os.path.join(tmp, "Game", "Binaries", "Win64"))
        open(os.path.join(tmp, "Game", "Binaries", "Win64", "DeepEnough.exe"), "w").close()
        # 运行库 / 安装器目录
        os.makedirs(os.path.join(tmp, "_CommonRedist", "DirectX"))
        open(os.path.join(tmp, "_CommonRedist", "DirectX", "DXSETUP.exe"), "w").close()
        # 该被名字规则跳过的
        open(os.path.join(tmp, "unins000.exe"), "w").close()
        open(os.path.join(tmp, "crashpad_handler.exe"), "w").close()
        # 非 exe
        open(os.path.join(tmp, "readme.txt"), "w").close()

    def test_depth_and_filters(self):
        with tempfile.TemporaryDirectory() as tmp:
            self._tree(tmp)
            names = {os.path.basename(p).lower() for p in gd.iter_exes(tmp)}
        self.assertIn("game.exe", names)
        self.assertIn("game-win64-shipping.exe", names)
        self.assertIn("deepenough.exe", names)   # 目录深度 3，要能覆盖到
        self.assertNotIn("toodeep.exe", names)   # 目录深度 4，超限
        self.assertNotIn("dxsetup.exe", names)   # 运行库目录被剪枝
        self.assertNotIn("unins000.exe", names)  # 卸载器
        self.assertNotIn("crashpad_handler.exe", names)
        self.assertNotIn("readme.txt", names)

    def test_missing_dir_is_empty(self):
        self.assertEqual(list(gd.iter_exes(r"Z:\definitely\not\here")), [])


class TestLabelFor(unittest.TestCase):
    def test_prefers_steam_library_dir(self):
        # GameConfigStore 的 ExeParentDirectory 本机把战雷标成 "Thunder"，Steam 目录名才对
        label = gd._label_for("aces.exe",
                              r"D:\SteamLibrary\steamapps\common\War Thunder\win64\aces.exe",
                              "Thunder", None)
        self.assertEqual(label, "War Thunder")

    def test_generic_parent_falls_back_to_stem(self):
        self.assertEqual(gd._label_for("SomeGame.exe", r"D:\Games\bin\SomeGame.exe", "bin", None),
                         "SomeGame")

    def test_java_uses_launch_args(self):
        # 本机 java.exe 的 ExeParentDirectory 是 "java"，看不出是哪个游戏；
        # GameConfigStore 里的 Arguments 写着 minecraft
        self.assertEqual(
            gd._label_for("java.exe", r"F:\11\我的世界\Java21\bin\java.exe", "java", "minecraft"),
            "Minecraft")

    def test_non_generic_parent_used(self):
        self.assertEqual(
            gd._label_for("komoeumamusume.exe", r"D:\KOMOE Game\komoemumamusume\komoeumumamusume.exe",
                          "komoemumamusume", None),
            "komoemumamusume")


class TestNonGameFilter(unittest.TestCase):
    def test_platform_software_excluded(self):
        self.assertTrue(gd._is_non_game("OBS Studio"))
        self.assertTrue(gd._is_non_game("wallpaper_engine"))
        self.assertTrue(gd._is_non_game("Steamworks Common Redistributables"))

    def test_real_games_kept(self):
        for name in ("How to Fish", "Project Zomboid", "Counter-Strike 2", "assettocorsa"):
            self.assertFalse(gd._is_non_game(name), name)


class TestClassify(unittest.TestCase):
    def setUp(self):
        self.found = {
            "game.exe": {"label": "A Game", "source": gd.SRC_WINDOWS,
                         "confidence": gd.CONF_AUTO, "path": None},
            "suspect.exe": {"label": "Maybe", "source": gd.SRC_PLATFORM,
                            "confidence": gd.CONF_HINT, "path": None},
        }

    def test_auto_is_game(self):
        self.assertEqual(gd.classify("Game.exe", self.found), "game")

    def test_hint_is_hint_not_game(self):
        # 疑似绝不能自动算成游戏，否则用户没机会拦
        self.assertEqual(gd.classify("suspect.exe", self.found), "hint")

    def test_not_games_overrides_everything(self):
        self.assertEqual(gd.classify("Game.exe", self.found, ["game.exe"]), "no")
        self.assertEqual(gd.classify("WYDRO-Win64-Shipping.exe", self.found,
                                     ["wydro-win64-shipping.exe"]), "no")

    def test_unreal_suffix_is_game(self):
        self.assertEqual(gd.classify("WYDRO-Win64-Shipping.exe", self.found), "game")
        self.assertEqual(gd.classify("MayDayMayDie-Win64-Shipping.exe", self.found), "game")

    def test_unknown_and_empty(self):
        self.assertEqual(gd.classify("chrome.exe", self.found), "no")
        self.assertEqual(gd.classify("", self.found), "no")
        self.assertEqual(gd.classify(None, self.found), "no")


class TestMergeIntoConfig(unittest.TestCase):
    def setUp(self):
        self.found = {
            "how to fish.exe": {"label": "How to Fish", "source": gd.SRC_PLATFORM,
                                "confidence": gd.CONF_AUTO, "path": None},
            "suspect.exe": {"label": "Suspect", "source": gd.SRC_PLATFORM,
                            "confidence": gd.CONF_HINT, "path": None},
        }
        self.base = {
            "games": ["starcitizen.exe"],
            "friendly": {"starcitizen.exe": "Star Citizen"},
            "not_games": [],
            "game_hints": [],
        }

    def _merge(self, cfg, observed):
        return gd.merge_into_config(cfg, self.found, observed, now=1_700_000_000)

    def test_appends_only_observed(self):
        """候选表里没跑过的 exe 不能进 games —— 否则名单会被目录枚举灌爆。"""
        cfg, added, hinted = self._merge(dict(self.base), ["how to fish.exe"])
        self.assertEqual(added, ["how to fish.exe"])
        self.assertEqual(cfg["games"], ["how to fish.exe", "starcitizen.exe"])
        self.assertEqual(hinted, [])

    def test_never_touches_existing_entries(self):
        cfg, _, _ = self._merge(dict(self.base), ["starcitizen.exe"])
        self.assertEqual(cfg["games"], ["starcitizen.exe"])
        self.assertEqual(cfg["friendly"]["starcitizen.exe"], "Star Citizen")

    def test_not_games_blocks_addition(self):
        base = dict(self.base, not_games=["how to fish.exe"])
        cfg, added, _ = self._merge(base, ["how to fish.exe"])
        self.assertEqual(added, [])
        self.assertNotIn("how to fish.exe", cfg["games"])

    def test_hint_goes_to_hints_not_games(self):
        cfg, added, hinted = self._merge(dict(self.base), ["suspect.exe"])
        self.assertEqual(added, [])
        self.assertEqual(hinted, ["suspect.exe"])
        self.assertIn("suspect.exe", cfg["game_hints"])
        self.assertNotIn("suspect.exe", cfg["games"])

    def test_promoting_hint_to_game_clears_hint(self):
        base = dict(self.base, game_hints=["how to fish.exe"])
        cfg, added, _ = self._merge(base, ["how to fish.exe"])
        self.assertEqual(added, ["how to fish.exe"])
        self.assertNotIn("how to fish.exe", cfg["game_hints"])

    def test_idempotent(self):
        cfg1, added1, _ = self._merge(dict(self.base), ["how to fish.exe", "suspect.exe"])
        cfg2, added2, hinted2 = self._merge(cfg1, ["how to fish.exe", "suspect.exe"])
        self.assertEqual(added1, ["how to fish.exe"])
        self.assertEqual(added2, [])
        self.assertEqual(hinted2, [])
        self.assertEqual(cfg1["games"], cfg2["games"])
        self.assertEqual(cfg1["game_hints"], cfg2["game_hints"])

    def test_friendly_only_filled_when_missing(self):
        base = dict(self.base, friendly={"how to fish.exe": "我起的名字"})
        cfg, _, _ = self._merge(base, ["how to fish.exe"])
        self.assertEqual(cfg["friendly"]["how to fish.exe"], "我起的名字")

    def test_records_scan_time(self):
        cfg, _, _ = self._merge(dict(self.base), ["how to fish.exe"])
        self.assertEqual(cfg["games_scan_at"], 1_700_000_000)

    def test_unreal_rule_process_gets_added(self):
        """只命中启发式规则（不在候选表里）的进程也要能进 games。"""
        cfg, added, _ = self._merge(dict(self.base), ["WYDRO-Win64-Shipping.exe"])
        self.assertEqual(added, ["wydro-win64-shipping.exe"])

    def test_empty_observed_changes_nothing_but_timestamp(self):
        cfg, added, hinted = self._merge(dict(self.base), [])
        self.assertEqual((added, hinted), ([], []))
        self.assertEqual(cfg["games"], ["starcitizen.exe"])


class TestSaveConfig(unittest.TestCase):
    def test_roundtrip_keeps_key_order_and_chinese(self):
        from common import save_config
        with tempfile.TemporaryDirectory() as tmp:
            path = os.path.join(tmp, "chrono_config.json")
            original = {
                "recording": True,
                "poll_interval": 1,
                "friendly": {"wechat.exe": "微信", "potplayer.exe": "PotPlayer"},
                "hidden": ["svchost.exe"],
                "games": ["starcitizen.exe"],
                "not_games": [],
                "games_scan_at": 0,
                "game_hints": [],
            }
            with open(path, "w", encoding="utf-8") as f:
                json.dump(original, f, ensure_ascii=False, indent=2)

            save_config({"games": ["a.exe", "starcitizen.exe"],
                         "not_games": ["b.exe"],
                         "game_hints": [],
                         "games_scan_at": 123}, path=path)

            with open(path, "r", encoding="utf-8") as f:
                text = f.read()
            got = json.loads(text)
            # 原有键顺序不能被打乱（friendly 那 140 项的顺序对 Rust 侧有影响）
            self.assertEqual(list(got.keys()),
                             ["recording", "poll_interval", "friendly", "hidden",
                              "games", "not_games", "games_scan_at", "game_hints"])
            self.assertEqual(list(got["friendly"].keys()), ["wechat.exe", "potplayer.exe"])
            self.assertIn("微信", text)  # 没有被转成 \uXXXX
            self.assertEqual(got["games"], ["a.exe", "starcitizen.exe"])
            self.assertEqual(got["not_games"], ["b.exe"])

    def test_creates_file_when_missing(self):
        from common import save_config
        with tempfile.TemporaryDirectory() as tmp:
            path = os.path.join(tmp, "chrono_config.json")
            save_config({"games": ["a.exe"]}, path=path)
            with open(path, "r", encoding="utf-8") as f:
                self.assertEqual(json.load(f), {"games": ["a.exe"]})

    def test_scan_merges_latest_pause_and_manual_denial(self):
        from common import edit_config, save_config

        with tempfile.TemporaryDirectory() as tmp:
            path = os.path.join(tmp, "chrono_config.json")
            save_config({"recording": True, "not_games": [], "unknown": {"keep": 123}}, path)
            scan = {"doom.exe": {"source": "steam", "label": "DOOM"}}
            # A user commits these settings after the scan starts but before it publishes.
            save_config({"recording": False, "not_games": ["doom.exe"]}, path)
            _, added, hinted = edit_config(lambda latest: gd.merge_into_config(latest, scan, ["doom.exe"]), path)
            self.assertEqual((added, hinted), ([], []))
            with open(path, encoding="utf-8") as f:
                current = json.load(f)
            self.assertIs(current["recording"], False)
            self.assertEqual(current["not_games"], ["doom.exe"])
            self.assertEqual(current["unknown"], {"keep": 123})


if __name__ == "__main__":
    unittest.main()
