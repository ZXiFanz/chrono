import json
import os
import tempfile
import unittest
from unittest import mock

import common
from common import config_path, friendly_name


class TestFriendlyName(unittest.TestCase):
    def test_known_case_insensitive(self):
        self.assertEqual(friendly_name("Notepad.exe"), "记事本")
        self.assertEqual(friendly_name("OBSIDIAN.EXE"), "Obsidian")
        self.assertEqual(friendly_name("wechatdevtools.exe"), "微信开发者工具")

    def test_fallback_strips_exe_and_underscores(self):
        self.assertEqual(friendly_name("some_unknown_app.exe"), "some unknown app")

    def test_fallback_keeps_unknown(self):
        self.assertEqual(friendly_name("Whatever"), "Whatever")

    def test_empty(self):
        self.assertEqual(friendly_name(""), "")

    def test_config_json_is_source_of_truth(self):
        """chrono_config.json 必须存在且可解析，含新增的友好名。"""
        path = config_path()
        self.assertTrue(os.path.exists(path), f"缺少配置文件: {path}")
        with open(path, encoding="utf-8") as f:
            cfg = json.load(f)
        self.assertEqual(cfg["friendly"]["starcitizen.exe"], "Star Citizen")
        self.assertEqual(cfg["friendly"]["dnplayer.exe"], "雷电模拟器")
        self.assertIn("wscript.exe", cfg["hidden"])
        # 发布配置保留友好名，不分发开发机识别出的个人游戏名单。
        for key in ("games", "not_games", "game_hints"):
            self.assertEqual(cfg[key], [])
        self.assertEqual(cfg["games_scan_at"], 0)

    def test_local_games_are_loaded_from_private_config(self):
        with tempfile.TemporaryDirectory() as tmp:
            path = os.path.join(tmp, "chrono_config.json")
            with open(path, "w", encoding="utf-8") as f:
                json.dump({"games": ["StarCitizen.exe"]}, f)
            with mock.patch.object(common, "config_path", return_value=path):
                self.assertIn("starcitizen.exe", common.load_config(strict=True)["games"])


class TestConfigUpdates(unittest.TestCase):
    def test_invalid_reload_preserves_pause_and_retries(self):
        paused = {"recording": False, "friendly": {"edit.exe": "编辑器"}}
        with tempfile.TemporaryDirectory() as tmp:
            path = os.path.join(tmp, "chrono_config.json")
            with mock.patch.multiple(common, CONFIG=paused.copy(), _CONFIG_MTIME=0,
                                     _FRIENDLY_LOOKUP=paused["friendly"].copy()), \
                    mock.patch.object(common, "config_path", return_value=path), \
                    mock.patch.object(common, "config_mtime", return_value=1):
                with open(path, "w", encoding="utf-8") as f:
                    f.write('{"recording":"false"}')
                self.assertFalse(common.reload_config_if_changed())
                self.assertFalse(common.CONFIG["recording"])
                self.assertEqual(common.friendly_name("edit.exe"), "编辑器")
                with open(path, "w", encoding="utf-8") as f:
                    json.dump({"recording": True, "friendly": {"edit.exe": "编辑"}}, f)
                self.assertTrue(common.reload_config_if_changed())
                self.assertTrue(common.CONFIG["recording"])
                self.assertEqual(common.friendly_name("edit.exe"), "编辑")

    def test_broken_reload_pauses_until_valid(self):
        with mock.patch.multiple(common, CONFIG={"recording": True}, _CONFIG_MTIME=0,
                                 _FRIENDLY_LOOKUP={}), \
                mock.patch.object(common, "config_mtime", return_value=2), \
                mock.patch.object(common, "load_config", side_effect=[
                    ValueError(), {"recording": True, "friendly": {}}]):
            self.assertFalse(common.reload_config_if_changed())
            self.assertFalse(common.CONFIG["recording"])
            self.assertTrue(common.reload_config_if_changed())
            self.assertTrue(common.CONFIG["recording"])

    def test_bad_json_cannot_be_overwritten(self):
        with tempfile.TemporaryDirectory() as tmp:
            path = os.path.join(tmp, "chrono_config.json")
            with open(path, "w", encoding="utf-8") as f:
                f.write('{"recording":false,')
            with self.assertRaises(ValueError):
                common.save_config({"recording": True}, path)
            with open(path, encoding="utf-8") as f:
                self.assertEqual(f.read(), '{"recording":false,')
            self.assertEqual(os.listdir(tmp), ["chrono_config.json"])


if __name__ == "__main__":
    unittest.main()
