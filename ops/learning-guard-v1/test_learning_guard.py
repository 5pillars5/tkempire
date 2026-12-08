import os
import sys
import unittest

sys.path.insert(0, os.path.dirname(__file__))
import learning_guard as lg  # noqa: E402


class LearningGuardTest(unittest.TestCase):
    def test_scratch_leaves_losses_and_streak_alone(self):
        mem = {'DOGE': {'wins': 1, 'losses': 0, 'streak': 1}}
        lg.record_outcome(mem, 'DOGE', lg.classify_outcome(-0.07))
        self.assertEqual(mem['DOGE'], {'wins': 1, 'losses': 0, 'streak': 1, 'scratches': 1})

    def test_streaks(self):
        mem = {}
        for o in ('LOSS', 'LOSS', 'WIN', 'WIN', 'WIN'):
            lg.record_outcome(mem, 'X', o)
        self.assertEqual((mem['X']['streak'], mem['X']['wins'], mem['X']['losses']), (3, 3, 2))

    def test_small_sample_never_blocks(self):
        # 0-11 is what hour 8 shows today: too few to block, only downsized
        a = lg.assess({'wins': 0, 'losses': 11}, 0.545, 0.451)
        self.assertFalse(a['block'])
        self.assertEqual(a['size_multiplier'], 0.5)

    def test_large_bad_sample_blocks(self):
        a = lg.assess({'wins': 4, 'losses': 26}, 0.545, 0.451)
        self.assertTrue(a['block'])
        self.assertEqual(a['size_multiplier'], 0.0)

    def test_large_ok_sample_does_not_block(self):
        a = lg.assess({'wins': 14, 'losses': 16}, 0.545, 0.451)
        self.assertFalse(a['block'])

    def test_shrinkage_toward_global(self):
        mean, _ = lg.posterior(5, 0, 0.5)
        self.assertAlmostEqual(mean, 10 / 15)


if __name__ == '__main__':
    unittest.main()
