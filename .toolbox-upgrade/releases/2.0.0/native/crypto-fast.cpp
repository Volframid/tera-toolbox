/*	<3 Pinkie Pie

	Thanks to P5yl0 (original C# implementation) & Meishu (pure JS port).

	Original C# source:
	https://github.com/P5yl0/TeraEmulator_2117a/tree/master/Tera_Emulator_Source_2117/GameServer/Crypt
*/

#ifdef __GNUC__
	#define __forceinline __attribute__((always_inline))
#endif

#include <cstdint>
#include <cstring>
#include <node.h>
#include <node_buffer.h>
#include <node_object_wrap.h>

namespace {
	using namespace v8;
	using namespace node;

	__forceinline Local<String> NewString(Isolate* isolate, const char* data) {
		return String::NewFromUtf8(isolate, data, NewStringType::kNormal).ToLocalChecked();
	}

	class TeraCrypto : public ObjectWrap {
		// Mirrored 32-bit sum tables [0..63]=s1, [64..127]=s2, [128..191]=s3 (768 bytes, L1d-hot).
		// Index 0 is sentinel 0; indices 1..N hold table entries; indices N+1..63 mirror 1.. for wrap-free 4-step unrolling.
		// Carry bits live in three 64-bit register-resident bitmasks (mask1, mask2, mask3),
		// removing ALL memory loads from the sequential carry recurrence critical path.
		alignas(64) uint32_t s[192];
		uint64_t mask1 = 0, mask2 = 0, mask3 = 0;
		uint32_t p1 = 0, p2 = 0, p3 = 0;
		uint32_t b1 = 0, b2 = 0, b3 = 0;
		uint32_t sum = 0;
		int pos = 0;

		explicit TeraCrypto(const unsigned int* data) {
			const uint32_t* d1 = reinterpret_cast<const uint32_t*>(data);
			const uint32_t* d2 = d1 + 55;
			const uint32_t* d3 = d1 + 112;

			s[0] = 0;
			s[64] = 0;
			s[128] = 0;

			uint64_t m1 = 0;
			for (int i = 0; i < 55; i++) {
				int j = i + 31;
				if (j >= 55) j -= 55;
				const uint64_t v = static_cast<uint64_t>(d1[i]) + static_cast<uint64_t>(d1[j]);
				s[1 + i] = static_cast<uint32_t>(v);
				m1 |= (v >> 32) << (1 + i);
			}
			for (int i = 0; i < 8; i++) {
				s[56 + i] = s[1 + i];
				m1 |= ((m1 >> (1 + i)) & 1ULL) << (56 + i);
			}
			mask1 = m1;

			uint64_t m2 = 0;
			for (int i = 0; i < 57; i++) {
				int j = i + 50;
				if (j >= 57) j -= 57;
				const uint64_t v = static_cast<uint64_t>(d2[i]) + static_cast<uint64_t>(d2[j]);
				s[65 + i] = static_cast<uint32_t>(v);
				m2 |= (v >> 32) << (1 + i);
			}
			for (int i = 0; i < 6; i++) {
				s[64 + 58 + i] = s[65 + i];
				m2 |= ((m2 >> (1 + i)) & 1ULL) << (58 + i);
			}
			mask2 = m2;

			uint64_t m3 = 0;
			for (int i = 0; i < 58; i++) {
				int j = i + 39;
				if (j >= 58) j -= 58;
				const uint64_t v = static_cast<uint64_t>(d3[i]) + static_cast<uint64_t>(d3[j]);
				s[129 + i] = static_cast<uint32_t>(v);
				m3 |= (v >> 32) << (1 + i);
			}
			for (int i = 0; i < 5; i++) {
				s[128 + 59 + i] = s[129 + i];
				m3 |= ((m3 >> (1 + i)) & 1ULL) << (59 + i);
			}
			mask3 = m3;
		}

		// Wrap-free step valid for up to 5 consecutive calls when starting at p1<=55, p2<=57, p3<=58.
		__forceinline static uint32_t step_nowrap(
			const uint32_t* __restrict s,
			const uint64_t m1, const uint64_t m2, const uint64_t m3,
			uint32_t& lp1, uint32_t& lp2, uint32_t& lp3,
			uint32_t& lb1, uint32_t& lb2, uint32_t& lb3) {
			const uint32_t d12 = lb1 ^ lb2;
			const uint32_t d13 = lb1 ^ lb3;
			const uint32_t d23 = lb2 ^ lb3;

			// (lp + 1) executes in parallel with (d12 & d13) before a single subtract.
			lp1 = (lp1 + 1u) - (d12 & d13);
			lp2 = (lp2 + 1u) - (d12 & d23);
			lp3 = (lp3 + 1u) - (d13 & d23);

			// BMI2 SHRX under /arch:AVX2 extracts all three next carry bits in parallel with zero memory loads.
			lb1 = static_cast<uint32_t>((m1 >> lp1) & 1ULL);
			lb2 = static_cast<uint32_t>((m2 >> lp2) & 1ULL);
			lb3 = static_cast<uint32_t>((m3 >> lp3) & 1ULL);

			return s[lp1] ^ s[64u + lp2] ^ s[128u + lp3];
		}

		void apply(char* __restrict data, size_t length) {
			int lpos = pos;
			uint32_t lsum = sum;

			if (lpos) {
				size_t off = static_cast<size_t>(4 - lpos);
				const char* sumBytes = reinterpret_cast<const char*>(&lsum);
				if (length < off) {
					for (size_t k = 0; k < length; k++) {
						data[k] ^= sumBytes[lpos + k];
					}
					pos = (lpos + static_cast<int>(length)) & 3;
					return;
				}
				switch (off) {
					case 1:
						data[0] ^= sumBytes[lpos];
						data += 1;
						break;
					case 2:
						data[0] ^= sumBytes[lpos];
						data[1] ^= sumBytes[lpos + 1];
						data += 2;
						break;
					case 3:
						data[0] ^= sumBytes[lpos];
						data[1] ^= sumBytes[lpos + 1];
						data[2] ^= sumBytes[lpos + 2];
						data += 3;
						break;
				}
				lpos = 0;
				length -= off;
				if (length == 0) {
					pos = 0;
					return;
				}
			}

			const uint32_t* __restrict st = s;
			const uint64_t m1 = mask1, m2 = mask2, m3 = mask3;
			uint32_t lp1 = p1, lp2 = p2, lp3 = p3;
			uint32_t lb1 = b1, lb2 = b2, lb3 = b3;

			// 16-byte unrolled loop: zero wrapping inside block, immediate 8-byte XOR writes to keep register pressure low.
			size_t len16 = length >> 4;
			while (len16--) {
				const uint32_t w0 = step_nowrap(st, m1, m2, m3, lp1, lp2, lp3, lb1, lb2, lb3);
				const uint32_t w1 = step_nowrap(st, m1, m2, m3, lp1, lp2, lp3, lb1, lb2, lb3);
				uint64_t q0;
				std::memcpy(&q0, data, 8);
				q0 ^= static_cast<uint64_t>(w0) | (static_cast<uint64_t>(w1) << 32);
				std::memcpy(data, &q0, 8);

				const uint32_t w2 = step_nowrap(st, m1, m2, m3, lp1, lp2, lp3, lb1, lb2, lb3);
				const uint32_t w3 = step_nowrap(st, m1, m2, m3, lp1, lp2, lp3, lb1, lb2, lb3);
				uint64_t q1;
				std::memcpy(&q1, data + 8, 8);
				q1 ^= static_cast<uint64_t>(w2) | (static_cast<uint64_t>(w3) << 32);
				std::memcpy(data + 8, &q1, 8);
				data += 16;

				lp1 -= (lp1 > 55u) ? 55u : 0u;
				lp2 -= (lp2 > 57u) ? 57u : 0u;
				lp3 -= (lp3 > 58u) ? 58u : 0u;
			}

			if (length & 8) {
				const uint32_t w0 = step_nowrap(st, m1, m2, m3, lp1, lp2, lp3, lb1, lb2, lb3);
				const uint32_t w1 = step_nowrap(st, m1, m2, m3, lp1, lp2, lp3, lb1, lb2, lb3);
				uint64_t q0;
				std::memcpy(&q0, data, 8);
				q0 ^= static_cast<uint64_t>(w0) | (static_cast<uint64_t>(w1) << 32);
				std::memcpy(data, &q0, 8);
				data += 8;
			}

			if (length & 4) {
				const uint32_t w0 = step_nowrap(st, m1, m2, m3, lp1, lp2, lp3, lb1, lb2, lb3);
				uint32_t word;
				std::memcpy(&word, data, 4);
				word ^= w0;
				std::memcpy(data, &word, 4);
				data += 4;
			}

			const size_t rem = length & 3;
			if (rem) {
				lsum = step_nowrap(st, m1, m2, m3, lp1, lp2, lp3, lb1, lb2, lb3);
				const char* sumBytes = reinterpret_cast<const char*>(&lsum);
				switch (rem) {
					case 1:
						data[0] ^= sumBytes[0];
						lpos = 1;
						break;
					case 2:
						data[0] ^= sumBytes[0];
						data[1] ^= sumBytes[1];
						lpos = 2;
						break;
					case 3:
						data[0] ^= sumBytes[0];
						data[1] ^= sumBytes[1];
						data[2] ^= sumBytes[2];
						lpos = 3;
						break;
				}
			}

			lp1 -= (lp1 > 55u) ? 55u : 0u;
			lp2 -= (lp2 > 57u) ? 57u : 0u;
			lp3 -= (lp3 > 58u) ? 58u : 0u;

			p1 = lp1; p2 = lp2; p3 = lp3;
			b1 = lb1; b2 = lb2; b3 = lb3;
			sum = lsum;
			pos = lpos;
		}

		static void Apply(const FunctionCallbackInfo<Value>& args) {
			if (args.Length() < 1) return;

			Local<Value> arg0 = args[0];
			if (!arg0->IsArrayBufferView()) return;

			Local<ArrayBufferView> view = arg0.As<ArrayBufferView>();
			const size_t len = view->ByteLength();
			if (len == 0) return;

			TeraCrypto* obj = ObjectWrap::Unwrap<TeraCrypto>(args.This());
			obj->apply(Buffer::Data(arg0), len);
		}

		static void New(const FunctionCallbackInfo<Value>& args) {
			Isolate* isolate = args.GetIsolate();

			if (!args.IsConstructCall()) {
				isolate->ThrowException(Exception::TypeError(NewString(isolate, "Constructor cannot be be invoked without \"new\"")));
				return;
			}
			if (args.Length() < 1) {
				isolate->ThrowException(Exception::TypeError(NewString(isolate, "key is required")));
				return;
			}

			Local<Value> arg0 = args[0];
			if (!arg0->IsArrayBufferView()) {
				isolate->ThrowException(Exception::TypeError(NewString(isolate, "key must be a buffer")));
				return;
			}
			if (Buffer::Length(arg0) != 680) {
				isolate->ThrowException(Exception::TypeError(NewString(isolate, "key must be 680 bytes long")));
				return;
			}

			TeraCrypto* obj = new TeraCrypto(reinterpret_cast<const unsigned int*>(Buffer::Data(arg0)));
			obj->Wrap(args.This());
			args.GetReturnValue().Set(args.This());
		}

	public:
		static void Init(Local<Object> module) {
			Isolate* isolate = Isolate::GetCurrent();
			Local<Context> context = isolate->GetCurrentContext();

			Local<FunctionTemplate> tpl = FunctionTemplate::New(isolate, New);
			tpl->SetClassName(NewString(isolate, "TeraCrypto"));
			tpl->InstanceTemplate()->SetInternalFieldCount(1);

			NODE_SET_PROTOTYPE_METHOD(tpl, "apply", Apply);

			module->Set(context, NewString(isolate, "exports"), tpl->GetFunction(context).ToLocalChecked());
		}
	};

	void Init(Local<Object> exports, Local<Object> module) {
		TeraCrypto::Init(module);
	}

	NODE_MODULE(NODE_GYP_MODULE_NAME, Init)
}
